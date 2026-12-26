/**
 * Portable host interface and request-context types for the vault REST layer
 * (T-700 Pass 2 — One Door Parity).
 *
 * Pure Web-standard / engine-only types: no Node/Bun built-ins and no imports
 * outside `packages/vault/core/src/`, so both the self-hosted box (Bun) and
 * Parachute Cloud (Cloudflare Workers / Durable Objects) implement the same
 * `DoorHost` seam and share one REST engine.
 */

import type { Attachment, Note, Store } from "../types.js";
import type { BuiltinWriteStanding } from "../store.js";
import type { TagHolders } from "../tag-change-guard.js";
import type { ValidationWarning } from "../schema-defaults.js";
import type { SkillAuthority } from "../skills.js";
import type { DiarizeHint } from "../transcription/provider.js";
import type { ValidatedTranscriptWriteback } from "../transcription/segments.js";

/**
 * Result of reading a vault's configured `private_tags`.
 *
 * - `"none"`    — no `private_tags` configured for this vault (empty set).
 * - `"ok"`      — configured list parsed cleanly.
 * - `"invalid"` — key present but unparseable, config unreadable, or store
 *                 unbound; callers MUST fail closed for tag-scoped tokens.
 */
export type PrivateTagsState =
  | { state: "none" }
  | { state: "ok"; tags: readonly string[] }
  | { state: "invalid"; reason?: string };

/** Minimal host slice needed by `core/src/rest/scope.ts`. */
export interface PrivateTagsHost {
  /** Vault name for diagnostics/logging. Omit when unbound. */
  readonly vaultName?: string;
  /** Read this vault's configured `private_tags` (fail-closed on `"invalid"`). */
  privateTags(): PrivateTagsState;
}

/**
 * Tag-scope context threaded through handlers. `allowed` is the
 * pre-expanded set of permitted tags (root + descendants), `raw` is the
 * original allowlist for error messages. Both null when the token is
 * unscoped — handlers fast-path on `allowed === null` and behave
 * identically to the pre-tag-scope code path.
 */
export type TagScopeCtx = {
  allowed: Set<string> | null;
  raw: string[] | null;
  /**
   * Under a grant (docs/SPEC-1.0-grants.md §4.1): a version is visible only if the types it had *then* are granted,
   * and a version with no recorded types is hidden from every narrow grant. Versions don't record types yet (core
   * #114/#115), so a grant sees no history: a version list is empty and a version answers as missing. A skills pin
   * (T-641 K2) sees none either, as a past version may hold skill text the member never read.
   */
  noHistory?: boolean;
  /** T-641 K2: `permissions.skills_pin` ("none" or 64-char sha256 hex). Null/undefined = unpinned. */
  skillsPin?: string | null;
};

export const NO_TAG_SCOPE: TagScopeCtx = { allowed: null, raw: null };

/**
 * Write-attribution context (vault#298) for REST writes — the principal
 * (`actor`) and interface (`via`) threaded from the authenticated request into
 * `store.createNote` / `store.updateNote`. Both null for paths without an auth
 * context (the no-op default). See `WriteContext` in core/src/notes.ts.
 */
export type WriteCtx = {
  actor: string | null;
  via: string | null;
  /**
   * Migration-bypass (vault#299). True when the caller holds `vault:migrate`
   * — strict-schema enforcement is skipped and the bypass is logged. Defaults
   * to false (full enforcement) for every normal write.
   */
  bypassStrict?: boolean;
  /**
   * T-476: a write credential without admin defining a type on `PUT /api/types/:name` (routing.ts). The handler lets
   * only what write may do through (type-write.ts `writeTypeProblem`), as MCP's manage-types does.
   */
  typeWriteOnly?: boolean;
  /** T-476: the caller may add, change or unmake a skill (an admin key; core skills.ts). Omitted: it may not. */
  maySkills?: boolean;
  /** T-476: the caller is a member of this vault, which someone else owns: it may not shape it (core type-write.ts). */
  member?: boolean;
  /** Schema 34 (T-643 §6.2): store-level write-class standing. */
  standing?: BuiltinWriteStanding;
};

export const NO_WRITE_CTX: WriteCtx = { actor: null, via: null };

/**
 * Portable auth summary derived by a door's router/auth layer before invoking
 * shared REST handlers. Decouples `core/src/rest/` from both box's `AuthResult`
 * and Cloud's JWT/grant auth objects.
 */
export interface RestAuth {
  readonly actor: string | null;
  readonly via: string | null;
  readonly scopes: readonly string[];
  readonly scopedTags: string[] | null;
  /** The folders a grant holds the caller to, beside its types; null or absent: anywhere. */
  readonly scopedPaths?: string[] | null;
  readonly skillsPin?: string | null;
  readonly admin: boolean;
  readonly write: boolean;
  readonly migrate?: boolean;
  readonly member?: boolean;
  readonly shell?: boolean;
  readonly grant?: boolean;
  readonly person?: string | null;
}

/** Structured audit payload logged when a `vault:migrate` write bypasses strict schema checks. */
export interface StrictBypassEvent {
  readonly actor: string | null;
  readonly via: string | null;
  readonly path?: string | null;
  readonly tags?: readonly string[];
  readonly violations: readonly ValidationWarning[];
}

/** Transcription availability reported on `GET /api/vault`. */
export interface TranscriptionCapability {
  enabled: boolean;
  /** `ready`, `off` (turned off on purpose) or `unavailable` (meant to run, but missing, broken or unreachable). */
  state?: "ready" | "off" | "unavailable";
  provider?: string;
  long_audio?: boolean;
  diarize?: boolean;
}

/** Embeddings availability reported on `GET /api/vault`. */
export interface EmbeddingCapability {
  enabled: boolean;
  state: "off" | "loading" | "ready" | "failing";
  provider?: string;
  model?: string;
  error?: string;
}

/** Valid values for vault `config.audio_retention`. */
export type AudioRetention = "keep" | "until_transcribed" | "never";

/** Mutable vault-level config fields accepted by `PATCH /api/vault`. */
export interface VaultConfigPatch {
  description?: string | null;
  audio_retention?: AudioRetention;
  auto_transcribe?: { enabled: boolean };
  /** `diarize: null` clears the vault's own setting (follow the default). */
  transcription?: { diarize: DiarizeHint | null };
  search?: { auto_hybrid: boolean } | null;
}

/** Vault metadata returned by `GET` / `PATCH /api/vault`. */
export interface VaultInfoState {
  name: string;
  description: string | null;
  created_at?: string;
  audio_retention?: AudioRetention;
  auto_transcribe?: { enabled?: boolean };
  transcription?: { diarize?: DiarizeHint };
  search?: { auto_hybrid?: boolean };
  published_tag?: string;
}

/** Legacy token reference entry returned when a tag is in use by tag-scoped tokens. */
export interface TagTokenReference {
  readonly id: string;
  readonly label: string;
}

/** File facts a host can read for an attachment stored outside SQLite (disk or R2). */
export interface AttachmentFileInfo {
  readonly exists: boolean;
  readonly size?: number;
}

/** Host-specific attachment storage callbacks (box filesystem vs Cloud R2). */
export interface AttachmentsHost {
  /** Validate/confine an attachment path for this vault; return canonical relative path or null if rejected. */
  confinePath?(relativePath: string): string | null;
  /** Whether a scoped or pinned caller may attach an existing storage path. */
  mayAttachPath?(
    relativePath: string,
    ownerVisible: (note: Note) => boolean | Promise<boolean>,
  ): boolean | Promise<boolean>;
  /** Stat an attachment file to populate `metadata.size` on attach. */
  statFile?(relativePath: string): AttachmentFileInfo | Promise<AttachmentFileInfo>;
  /** Notify the host that attachment bytes changed (e.g. invalidate usage cache). */
  onBytesChanged?(): void;
}

/** Readiness + policy decision for transcribing a newly attached file. */
export type AttachmentTranscriptionDecision =
  | { action: "skip" }
  | { action: "enqueue"; origin: "legacy" | "auto"; starting?: boolean }
  | {
      action: "fail";
      origin: "legacy" | "auto";
      code: string;
      reason: string;
    };

/** Host-specific auto-transcription hooks (box background worker vs Cloud queue). */
export interface AutoTranscribeHost {
  /** Whether auto-transcription is enabled for this vault (fallback when `decide` is omitted). */
  shouldAutoTranscribe?(mimeType: string): boolean;
  /** Full readiness + policy decision for an attachment upload (takes precedence over `shouldAutoTranscribe`). */
  decide?(opts: { mimeType: string; transcribe?: boolean }): AttachmentTranscriptionDecision;
  /** Log/warn when transcription is refused (`decision.action === "fail"`). */
  onRefused?(reason: string): void;
  /** Replace a pending stub marker on the note when an explicit legacy transcription fails at attach time. */
  onLegacyRefused?(note: Note, segmentIndex: number | undefined): void | Promise<void>;
  /** Notify/enqueue transcription after an audio attachment is added or retried. */
  enqueue?(noteId: string, attachmentId: string): void | Promise<void>;
}

/** Optional JSON body arguments for `POST /notes/:idOrPath/retry-transcription` (T-701 C7). */
export interface RetryTranscriptionOptions {
  /** Target a single attachment on this note (failed, never transcribed, or re-requested). */
  attachmentId?: string;
  /** Optional diarization override (`true | false | "auto"`); omitted preserves stored attachment setting. */
  diarize?: DiarizeHint;
}

/**
 * Host capability seam implemented by each door (self-hosted box, Parachute Cloud)
 * and passed into portable REST handlers under `core/src/rest/`.
 */
export interface DoorHost extends PrivateTagsHost {
  /** Vault identifier/name for this request. */
  readonly vaultName: string;

  /** Read this vault's configured `private_tags` (fail-closed on `"invalid"`). */
  privateTags(): PrivateTagsState;

  /** The vault's published tag (defaults to `"publish"`). */
  publishedTag?(): string;

  /** Live tag-scope holders (keys/grants, private_tags, publishedTag) for `tagChangeGuard`. */
  tagHolders?(): TagHolders | Promise<TagHolders>;

  /** Legacy token references to a tag (box token-store; omitted on Cloud). */
  findTokensReferencingTag?(tag: string): TagTokenReference[] | Promise<TagTokenReference[]>;

  /** Encode a narrow writer's view into a `links.scope` label for deferred link healing. */
  linkScopeName?(rawTags: string[] | null | undefined, skillsPin: string | null | undefined, folders: readonly string[] | null): string | null;

  /** Audit log hook for `vault:migrate` strict-schema bypasses. */
  logStrictBypass?(event: StrictBypassEvent): void;

  /**
   * Register background work that must outlive the HTTP response
   * (e.g. Cloudflare Durable Object `ctx.waitUntil`). No-op on box.
   */
  afterResponse?(p: Promise<unknown>): void;

  /** Read current vault info/config (`GET /api/vault`). */
  vaultInfo?(): VaultInfoState | Promise<VaultInfoState>;

  /** Persist a validated `PATCH /api/vault` update. */
  patchVaultConfig?(patch: VaultConfigPatch): VaultInfoState | Promise<VaultInfoState>;

  /** Probe transcription capability for `GET /api/vault`. */
  transcriptionCapability?(): Promise<TranscriptionCapability>;

  /** Probe embeddings capability for `GET /api/vault`. */
  embeddingCapability?(): Promise<EmbeddingCapability>;

  /** Admin-only last-export stamp for `GET /api/vault`. */
  lastExport?(): { last_export_at: string | null; last_export_by: string | null } | null | Promise<{ last_export_at: string | null; last_export_by: string | null } | null>;

  /** Host-managed attachment bytes hooks. */
  attachments?: AttachmentsHost;

  /** Host-managed audio auto-transcription hooks. */
  autoTranscribe?: AutoTranscribeHost;

  /** Host-specific `POST /notes/:idOrPath/retry-transcription` handler (stays host-side until Phase 3). */
  retryTranscription?(
    note: Note,
    skillAuthority: SkillAuthority,
    options?: RetryTranscriptionOptions,
  ): Promise<Response>;

  /** Host-specific `PUT /notes/:idOrPath/attachments/:attachmentId/transcript` write-back handler (T-701 C6). */
  writeTranscript?(
    note: Note,
    attachment: Attachment,
    payload: ValidatedTranscriptWriteback,
    skillAuthority: SkillAuthority,
    /** Whether the caller's scope covers a note this write would touch (`null`: a new transcript note). */
    inScope: (note: Note | null) => boolean,
  ): Promise<Response>;

  /** Whether built-in `shell`/`trust` writes require the `shell` claim on this door. */
  readonly requireShellClaim?: boolean;
}

/** Per-request bundle passed to portable REST handlers. */
export interface RestContext {
  readonly store: Store;
  readonly host: DoorHost;
  readonly tagScope: TagScopeCtx;
  readonly writeCtx: WriteCtx;
  readonly auth?: RestAuth;
}
