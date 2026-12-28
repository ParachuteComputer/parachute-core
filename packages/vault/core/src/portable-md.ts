/**
 * Portable markdown knowledge-base format — lossless export/import for any
 * markdown+frontmatter consumer (Obsidian, Logseq, Foam, Quartz, Dendron,
 * static-site generators).
 *
 * The format is **not Obsidian-specific** — Obsidian happens to consume it
 * cleanly because Obsidian's `.md + YAML frontmatter` shape is the
 * de-facto knowledge-base interchange format. Anchoring the function name
 * to the format (rather than to one consumer) keeps the door open as
 * other consumers adopt the same shape.
 *
 * ## Why this exists separately from `obsidian.ts`
 *
 * `obsidian.ts` ships a lossy export (no IDs, no typed links, no
 * schemas, no attachments, no idempotency). That's fine for one-shot
 * "give me an Obsidian copy" but it can't round-trip back to byte-equivalent
 * vault state. Several real use cases want round-trip:
 *   - Gitcoin Brain's vault-as-primary + git-as-projection architecture.
 *   - Disaster recovery (backups that restore exact state).
 *   - Audit trails not dependent on vault's internal storage.
 *   - Migrations between vault hosts.
 *
 * This module implements the lossless format. `obsidian.ts` stays as a
 * deprecated back-compat shim so existing callers don't break.
 *
 * ## Format
 *
 * ```
 * <export-dir>/
 *   .parachute/
 *     vault.yaml              # vault meta + export format version
 *     schemas/<tag>.yaml      # per-tag: description, fields, relationships, parent_names
 *     attachments/<att-id>/<filename>   # binary files (PR 2; #308)
 *   <note.path>.md            # one file per note
 * ```
 *
 * ## Frontmatter (per-note, fixed top-level key order)
 *
 * ```yaml
 * ---
 * id: 01HGZ9...
 * path: Inbox/2026-05-12-meeting
 * tags:
 *   - meeting
 *   - donor-pipeline
 * metadata:                   # alpha-sorted keys
 *   priority: high
 * links:                      # typed links (non-wikilink)
 *   - target: 01HGZA...
 *     relationship: derived-from
 *     metadata: { source: git://... }
 * attachments:                # PR 2 (#308)
 *   - id: att_01HGZB...
 *     path: 2026-05-12/audio.m4a
 *     mime_type: audio/mp4
 *   - body_link: ../.parachute/attachments/att_01HGZC.../map.png
 *     id: att_01HGZC...       # body_link: the target the export wrote for
 *     path: 2026-05-12/map.png  # this note's /api/storage/ links (T-318 #8)
 *     mime_type: image/png
 * created_at: 2026-05-12T10:00:00.000Z
 * updated_at: 2026-05-12T11:23:45.123Z
 * ---
 * <note content with [[wikilinks]] preserved verbatim>
 * ```
 *
 * ## Idempotency
 *
 * - Top-level frontmatter keys emitted in fixed order (above).
 * - Nested object keys alpha-sorted.
 * - Booleans `true`/`false`; numbers as-is; strings bare unless they
 *   contain YAML-meaningful characters, then single-quoted. A list item with
 *   a colon anywhere is always quoted.
 * - Trailing newline after closing `---`.
 *
 * Pin: vault → export → re-export → byte-identical bytes.
 *
 * See vault#308.
 */

import { readdirSync, readFileSync, realpathSync, statSync, lstatSync, mkdirSync, writeFileSync, copyFileSync, existsSync, rmSync, openSync, readSync, closeSync } from "fs";
import { basename, join, relative, extname, dirname, posix, resolve as resolvePath, sep as pathSep } from "path";
import type { Database, SQLQueryBindings } from "bun:sqlite";
import type { Store, Note, Link, Attachment } from "./types.js";
import type { TagRecord } from "./tag-schemas.js";
import { getPlainTag, listPlainTags, maxVersionsProblem, ParentCycleError, upsertPlainTag } from "./tag-schemas.js";
import { normalizePath } from "./paths.js";
import { IndexedFieldLimitError, pruneOrphanedIndexedFields } from "./indexed-fields.js";
import {
  BUILTIN_TYPES,
  builtinsIn,
  BuiltinTypeLockedError,
  type BuiltinDef,
  heldFields,
  isBuiltinType,
  isLegacyParachuteName,
  renamedBuiltin,
  pathMatchesPinned,
  pinnedTrustTypeForPath,
  reshape,
  validateBuiltinRecord,
} from "./builtin-types.js";
import type { BuiltinWriteStanding } from "./store.js";
import { afterCommit, transactionAsync } from "./txn.js";
import { timestampToMs } from "./cursor.js";
import { computeDisplayTitle } from "./display-title.js";
import { vaultId, storedVaultId, vaultHasBeenUsed, vaultIsNew } from "./vault-id.js";
import { restoreLinkScopes } from "./link-rewrites.js";
import { hasRenamer, isExternalUri, scopeView } from "./wikilinks.js";
import { walkNotesPaged } from "./notes.js";

// ---------------------------------------------------------------------------
// Format constants
// ---------------------------------------------------------------------------

/** Bumped when the export format makes a backward-incompatible change. Schema 35 ships Format 4 as default: Format 3
 *  with a record's own links as a `parachute.links` map (T-655 D10). */
export const EXPORT_FORMAT_VERSION = 4;

/** The export formats this program writes (`--format`): 3 is the default (flat fields + separate `types:` / `tags:`);
 *  1 and 2 remain writable on explicit request and readable forever. */
export type ExportFormat = 1 | 2 | 3 | 4;
export const READABLE_FORMATS: readonly number[] = [1, 2, 3, 4];

/** Sidecar directory name. Dot-prefixed so it matches Obsidian's `.obsidian/`
 *  convention — directory walkers that skip dot-dirs (including our own
 *  `walkMarkdownFiles` below) won't accidentally re-import schemas/vault-meta
 *  as notes; consumers like Logseq/Foam/Quartz don't see the sidecar. */
export const SIDECAR_DIR = ".parachute";

/**
 * Subdirectory under the sidecar where per-note metadata sidecars live
 * for non-frontmatter-compatible extensions (vault#328). One YAML file
 * per note, keyed by note id: `.parachute/notes-meta/<note-id>.yaml`.
 * Mirrors the inline-frontmatter shape so the parser can chew either.
 */
export const NOTES_META_DIR = "notes-meta";

/** The served URL prefix the app writes into note bodies for attachments. */
const STORAGE_URL_PREFIX = "/api/storage/";

/**
 * Extensions whose serialized form carries metadata as inline YAML
 * frontmatter at the top of the content file. `.md` is the canonical
 * case; `.mdx` joins it because MDX's parser accepts the same `---`
 * delimited preamble (and MDX in notes is planned).
 * Anything else is sidecar-required — see `core/src/portable-md.ts`
 * write/read paths.
 *
 * Easy to extend later — e.g. `.org` if/when a real workflow demands
 * it. Today's set is conservative: only formats whose parser semantics
 * we've explicitly validated.
 */
const FRONTMATTER_COMPAT_EXTENSIONS = new Set(["md", "mdx"]);

export function supportsInlineFrontmatter(extension: string): boolean {
  return FRONTMATTER_COMPAT_EXTENSIONS.has(extension.toLowerCase());
}

/** Order in which top-level frontmatter keys are emitted. Fixed — required
 *  for byte-identical re-exports of unchanged vault state. `extension` is
 *  emitted right after `path` so the suffix story sits with the
 *  filesystem-location story; emitted only when non-default ("md"
 *  doesn't get a frontmatter line so the existing `.md`-only corpus
 *  diffs cleanly against pre-vault#328 exports). */
const FRONTMATTER_KEY_ORDER = [
  "id",
  "path",
  "extension",
  "tags",
  "metadata",
  "links",
  "attachments",
  "created_at",
  "updated_at",
] as const;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Per-note shape written into one file (frontmatter + content for
 *  `.md`/`.mdx`; raw content + sidecar metadata for everything else). */
export interface PortableNote {
  id: string;
  path?: string;
  content: string;
  /**
   * File extension (vault#328). Defaults to "md" when omitted —
   * back-compat with PR1/PR2 exports that predate the extension axis.
   * Controls both the file suffix on disk AND whether metadata goes
   * inline as frontmatter (`md`, `mdx`) or in a sidecar
   * (`csv`/`yaml`/`json`/etc).
   */
  extension?: string;
  metadata?: Record<string, unknown>;
  /** Schema 34 (Format 3): the record's types (`record_types`). */
  types?: string[];
  tags?: string[];
  links?: PortableLink[];
  /** Format 4 (T-655 D10): the record's own links (added with `links`, not its body's or fields'), any state. */
  direct_links?: PortableDirectLink[];
  /** Format 4: the narrow views the record's body and field links were written in (D1/D3). */
  link_scopes?: PortableLinkScope[];
  attachments?: PortableAttachmentRef[];
  created_at: string;
  updated_at?: string;
}

/** A typed-link relationship serialized in frontmatter. Target is a note ID
 *  (stable across renames). Missing targets at import time skip with a
 *  warning rather than aborting the import. */
export interface PortableLink {
  target: string;
  relationship: string;
  metadata?: Record<string, unknown>;
}

/**
 * A record's own link in a Format 4 export (T-655 D10). In the file it is one value of `parachute.links`, a map from
 * relationship to a value or a list of them: `"[[file|Title]]"`, `{link: "[[file|Title]]", metadata?, scope?}`, or a
 * link out `{href, label?, metadata?}`. `file` is the record's path (its id when it has none); a link still waiting
 * for its record is `[[words]]`, the words it was written with. On import the file resolves as a link's target does.
 */
export interface PortableDirectLink {
  relationship: string;
  /** The record: its path or id, or the words a waiting link was written with. */
  file?: string;
  title?: string;
  href?: string;
  label?: string;
  metadata?: Record<string, unknown>;
  /** The narrow view the link was written in; kept on import into the same vault only (D3). */
  scope?: string;
}

/**
 * A body or field link a narrow key wrote, in a Format 4 export: `parachute.link_scopes` lists `{via, relationship,
 * words, scope}`. The link itself comes back from the text or the field; this says whose view it lives in, so an
 * import into the same vault resolves it in that view again (D1, D3). `target`: the record the link goes to, or went to
 * before it was deleted, when a key renamed that record (`renamedBy`): the link keeps it, though that key may not see it any more.
 */
export interface PortableLinkScope {
  via: "body" | "field";
  relationship: string;
  words: string;
  scope: string;
  target?: string;
}

/** Attachment reference in frontmatter. Binary file lives at
 *  `.parachute/attachments/<id>/<filename>`. PR 2 wires the file copy;
 *  PR 1 emits the reference. */
export interface PortableAttachmentRef {
  id: string;
  path: string;
  mime_type: string;
  metadata?: Record<string, unknown>;
  /**
   * Export-only (T-318 #8). The app links an attached file into a markdown
   * body as `[name](/api/storage/<path>)` (or `![name](…)`), a URL only a
   * running vault serves. When the export copied this binary and rewrote at
   * least one such link in the note's body, this is the target it wrote in
   * its place: the percent-encoded path from the note file to the copied
   * file (`../.parachute/attachments/<id>/<basename>`). Import turns exactly
   * that target back into the storage link and drops the key, so the body
   * and the attachment row come back as stored. Absent means the body was
   * written as stored for this attachment. Additive: older importers ignore
   * it (and keep the relative links), so the format version stays 1.
   */
  body_link?: string;
}

/** Vault-level metadata in `.parachute/vault.yaml`. */
export interface PortableVaultMeta {
  name?: string;
  description?: string;
  /** Format 4 (T-655 D3): the exporting vault's id, so an import can tell it is going home. Absent from a never-used
   * vault's export (no records, live or deleted). */
  vault_id?: string;
  export_format_version: number;
  exported_at: string;
}

/** Stats returned from `exportVaultToDir`. */
export interface ExportStats {
  notes: number;
  schemas: number;
  attachments: number;
  /**
   * Per-note metadata sidecars written for non-frontmatter-compatible
   * extensions (vault#328). For `.md`/`.mdx` notes this stays 0 —
   * metadata is inline. For `.csv`/`.yaml`/`.json` notes, one sidecar
   * per note.
   */
  sidecars: number;
  /**
   * True when the export ran on a case-insensitive filesystem (macOS
   * APFS default, Windows NTFS, FAT/exFAT) — whether or not any
   * collision actually occurred. The probe runs once per export
   * regardless of the note set; this field reflects the probe's
   * outcome. To detect actual collisions, check
   * `disambiguated_paths.length > 0`. See vault#327.
   */
  case_insensitive_fs: boolean;
  /**
   * Per-note disambiguation detail when the export's case-insensitive
   * filesystem would otherwise silently collapse notes whose paths
   * differ only by case (vault#327). Each entry records the original
   * path + the suffixed on-disk filename so the operator can audit.
   * Empty on case-sensitive filesystems and on case-insensitive
   * filesystems with no collisions.
   */
  disambiguated_paths: Array<{ note_id: string; original_path: string; disambiguated_filename: string }>;
  /** Set when caller passed `since`; counts notes whose `updated_at >= since`. */
  filtered_by_since: boolean;
  /**
   * Number of notes skipped because their resolved write target escaped
   * the export root. Operators / programmatic callers (e.g. PR 2's
   * importer) inspect this to decide whether to treat the export as
   * complete. The corresponding entries are detailed in `skipped_notes`.
   * vault#318.
   */
  skipped_traversal: number;
  /**
   * Per-skipped-note detail. Each entry pairs the offending note's path
   * with the human-readable reason it was skipped. Empty when nothing
   * was skipped.
   */
  skipped_notes: Array<{ path: string | undefined; reason: string }>;
  /**
   * Per-skipped-attachment detail. Skipped reasons: source file missing,
   * source path escapes assetsDir, dest path escapes outDir. Importer
   * uses this to distinguish expected-missing from data corruption.
   */
  skipped_attachments: Array<{ note_id: string; attachment_id: string; path: string; reason: string }>;
}

// ---------------------------------------------------------------------------
// YAML emitter (idempotent, hand-rolled — no new dep)
// ---------------------------------------------------------------------------

/**
 * Quote a string when it contains YAML-meaningful characters. Mirrors the
 * subset of YAML 1.2 plain-scalar rules that matter for our payloads:
 * leading whitespace / `-` / `?` / `:` / `#` / `&` / `*` / `!` / `|` / `>`,
 * leading/trailing whitespace, embedded `:` followed by whitespace,
 * embedded newlines / control characters, or values that would parse as
 * boolean/null/numeric.
 *
 * Newline detection is critical (vault#317 F1): vault `metadata` is
 * `Record<string, unknown>` and notes legitimately carry multi-line
 * strings (transcripts, descriptions, body-as-metadata). Without a
 * newline check, single-quoting splits the value across physical lines
 * and the parser silently truncates or corrupts. Multi-line values fall
 * through to `quoteString` which switches to the double-quoted form
 * with `\n` escapes so the whole value stays on one line.
 */
function needsQuote(s: string): boolean {
  if (s === "") return true;
  if (s !== s.trim()) return true;
  // Booleans / null / numbers — would round-trip as a different type.
  if (s === "true" || s === "false" || s === "null") return true;
  if (/^-?\d+(\.\d+)?$/.test(s)) return true;
  // YAML-meaningful starters, including the flow indicators and quotes: an
  // unquoted `[[note]]` or `{x}` re-parses as a list or map (T-36).
  if (/^[-?:&*!|>%@`#[\]{},'"]/.test(s)) return true;
  // Embedded `: ` (key/value separator) or `#` (comment) makes a plain
  // scalar ambiguous.
  if (s.includes(": ") || s.includes(" #")) return true;
  // Embedded newlines / control characters require the double-quoted
  // escape form. vault#317 F1.
  // eslint-disable-next-line no-control-regex
  if (/[\n\r\t\v\f\x00-\x08\x0e-\x1f]/.test(s)) return true;
  return false;
}

/**
 * Quote a string for YAML emission. Strings containing newlines or other
 * control characters use the **double-quoted** form with escape sequences
 * (so the value stays on one physical YAML line — single-quoted multi-
 * line splits the parser, vault#317 F1). All other quoted strings use the
 * single-quoted form (cleaner output; YAML 1.2 escapes `'` by doubling).
 */
function quoteString(s: string): string {
  // eslint-disable-next-line no-control-regex
  if (/[\n\r\t\v\f\x00-\x08\x0e-\x1f]/.test(s)) {
    // Double-quoted with escape sequences. Escape backslash first so we
    // don't double-escape the escapes themselves.
    const escaped = s
      .replace(/\\/g, "\\\\")
      .replace(/"/g, "\\\"")
      .replace(/\n/g, "\\n")
      .replace(/\r/g, "\\r")
      .replace(/\t/g, "\\t")
      .replace(/\v/g, "\\v")
      .replace(/\f/g, "\\f")
      // eslint-disable-next-line no-control-regex
      .replace(/[\x00-\x08\x0e-\x1f]/g, (ch) => `\\x${ch.charCodeAt(0).toString(16).padStart(2, "0")}`);
    return `"${escaped}"`;
  }
  return `'${s.replace(/'/g, "''")}'`;
}

/**
 * A scalar as a list item. `- https://x` is a string in YAML, but this module's
 * parser read `- key:value` as an object until T-395, and importers from before
 * then are still out there, so an item with a colon anywhere is quoted (also
 * `- ends:`, a key with no value in any YAML). Only list items: a colon in a
 * `key: value` scalar was always safe, and quoting those would rewrite every
 * timestamp and URL in every existing export and git mirror.
 */
function emitListItem(value: unknown): string {
  return typeof value === "string" && value.includes(":") ? quoteString(value) : emitScalar(value);
}

/**
 * A mapping key as written. A plain word (`[\w][\w.-]*`) goes out bare, as it
 * always has; any other key (`it's`, `@at`, `#hash`, `[x]`, `-dash`, `a: b`,
 * a space, a non-ASCII letter) is quoted, or the reader would skip the line or
 * read the key as YAML syntax (#75).
 */
function emitKey(key: string): string {
  return PLAIN_KEY.test(key) ? key : quoteString(key);
}
const PLAIN_KEY = /^[\w][\w.-]*$/;

function emitScalar(value: unknown): string {
  if (value === null) return "null";
  if (value === undefined) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "null";
  if (typeof value === "string") {
    return needsQuote(value) ? quoteString(value) : value;
  }
  // Fallback — shouldn't happen for primitives but defensive.
  return quoteString(String(value));
}

/**
 * Emit an object as YAML at the given indent depth. Keys alpha-sorted for
 * idempotency. Nested objects recurse; arrays use block-style for
 * readability. Inline `{ ... }` is used only for objects nested in array
 * items at depth >= 2 to keep the output compact.
 */
function emitObject(obj: Record<string, unknown>, indent: number): string {
  const keys = Object.keys(obj).sort();
  if (keys.length === 0) return "{}";
  const pad = "  ".repeat(indent);
  const lines: string[] = [];
  for (const key of keys) {
    lines.push(`${pad}${emitKey(key)}: ${emitValueInline(obj[key], indent + 1) ?? ""}`);
    const block = emitValueBlock(obj[key], indent + 1);
    if (block !== null) {
      // Block form was used — replace the inline placeholder above with the
      // block form. Done by overwriting the last pushed line with key: only.
      lines[lines.length - 1] = `${pad}${emitKey(key)}:`;
      lines.push(block);
    }
  }
  return lines.join("\n");
}

/**
 * Inline form of a value when it fits on one line; null when block form
 * should be used instead (caller emits `key:` then the block on the next
 * lines).
 */
function emitValueInline(value: unknown, indent: number): string | null {
  if (value === null || value === undefined) return "null";
  if (typeof value === "boolean" || typeof value === "number" || typeof value === "string") {
    return emitScalar(value);
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    return null; // block form
  }
  if (typeof value === "object") {
    if (Object.keys(value as object).length === 0) return "{}";
    return null; // block form
  }
  return emitScalar(value);
}

function emitValueBlock(value: unknown, indent: number): string | null {
  const pad = "  ".repeat(indent);
  if (Array.isArray(value) && value.length > 0) {
    const lines: string[] = [];
    for (const item of value) {
      if (item === null || typeof item !== "object" || Array.isArray(item)) {
        // Scalar / array item — single line with `- `.
        lines.push(`${pad}- ${emitListItem(item)}`);
      } else {
        // Object item: emit keys with `- ` prefix on the first key, hanging
        // indent for the rest. Alpha-sort keys for idempotency.
        const keys = Object.keys(item as Record<string, unknown>).sort();
        const obj = item as Record<string, unknown>;
        let first = true;
        for (const key of keys) {
          const prefix = first ? `${pad}- ` : `${pad}  `;
          const inline = emitValueInline(obj[key], indent + 2);
          if (inline !== null) {
            lines.push(`${prefix}${emitKey(key)}: ${inline}`);
          } else {
            lines.push(`${prefix}${emitKey(key)}:`);
            const block = emitValueBlock(obj[key], indent + 2);
            if (block !== null) lines.push(block);
          }
          first = false;
        }
      }
    }
    return lines.join("\n");
  }
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    if (Object.keys(value as object).length === 0) return null;
    return emitObject(value as Record<string, unknown>, indent);
  }
  return null;
}

/**
 * Emit a complete YAML document. Used for sidecar files
 * (`vault.yaml`, `schemas/<tag>.yaml`). Trailing newline included.
 */
export function emitYamlDoc(obj: Record<string, unknown>): string {
  return emitObject(obj, 0) + "\n";
}

// ---------------------------------------------------------------------------
// Format 2 emitter and frontmatter shape (T-463, 0.9.3)
// ---------------------------------------------------------------------------

/**
 * Format 2 puts a record's fields flat at the top of the frontmatter (Obsidian reads them as properties), `tags:` as a
 * plain list of names, and everything Parachute keeps for itself (id, path, extension, links, attachments, the two
 * timestamps) in one `parachute:` block. Two top-level names are therefore taken: `tags` and `parachute`. A record
 * field with either name, with any number of `_` in front, is written with one more `_`, and read back with one less,
 * so a field can never be taken for a reserved key and every field name round-trips.
 */
const V2_TAGS_KEY = "tags";
const V2_BLOCK_KEY = "parachute";
const V2_RESERVED_FIELD = /^_*(?:tags|parachute)$/;
const V2_ESCAPED_FIELD = /^_+(?:tags|parachute)$/;

const V3_TYPES_KEY = "types";
const V3_RESERVED_FIELD = /^_*(?:types|tags|parachute)$/;
const V3_ESCAPED_FIELD = /^_+(?:types|tags|parachute)$/;

/** A record field's name as written at the top level of a format 2 file. */
export function v2FieldKey(field: string): string {
  return V2_RESERVED_FIELD.test(field) ? `_${field}` : field;
}

/** The record field a top-level key of a format 2 file stands for. */
export function v2FieldFromKey(key: string): string {
  return V2_ESCAPED_FIELD.test(key) ? key.slice(1) : key;
}

/** A record field's name as written at the top level of a format 3 file (escapes `types`, `tags`, `parachute`). */
export function v3FieldKey(field: string): string {
  return V3_RESERVED_FIELD.test(field) ? `_${field}` : field;
}

/** The record field a top-level key of a format 3 file stands for. */
export function v3FieldFromKey(key: string): string {
  return V3_ESCAPED_FIELD.test(key) ? key.slice(1) : key;
}

/** What a YAML double-quoted string has to escape: controls, DEL and the C1 controls (NEL included), the Unicode line
 *  and paragraph separators, the byte-order mark, the two non-characters and lone surrogates. */
// eslint-disable-next-line no-control-regex
const V2_ESCAPED_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\ufeff\ufffe\uffff]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

function v2Escape(ch: string): string {
  switch (ch) {
    case "\n": return "\\n";
    case "\r": return "\\r";
    case "\t": return "\\t";
  }
  const code = ch.charCodeAt(0);
  return code < 0x100 ? `\\x${code.toString(16).padStart(2, "0")}` : `\\u${code.toString(16).padStart(4, "0")}`;
}

/** Plain-scalar words that YAML 1.1 or 1.2 readers take for something other than a string. */
const V2_WORDS = /^(?:true|false|yes|no|on|off|y|n|null|~)$/i;
/** Numbers in YAML 1.1 and 1.2: decimal, float, exponent, hex, octal, inf, nan, and `_` digit groups. */
const V2_NUMBERS = /^(?:[-+]?(?:\.\d+|\d[\d_]*(?:\.[\d_]*)?)(?:[eE][-+]?\d+)?|[-+]?0[xX][0-9a-fA-F_]+|[-+]?0[oO]?[0-7_]+|[-+]?0[bB][01_]+|[-+]?\d+(?::[0-5]?\d)+(?:\.\d*)?|[-+]?\.(?:inf|Inf|INF)|\.(?:nan|NaN|NAN))$/;

function v2NeedsQuote(s: string): boolean {
  if (s === "" || s !== s.trim()) return true;
  if (V2_WORDS.test(s) || V2_NUMBERS.test(s)) return true;
  if (/^[-?:,[\]{}#&*!|>'"%@`]/.test(s)) return true;
  if (s.includes(": ") || s.includes(" #") || s.endsWith(":")) return true;
  // `<<` is YAML 1.1's merge key, `=` its value key.
  return s === "<<" || s === "=";
}

/** A string as one YAML scalar: plain when every reader reads it back as that string, else single-quoted, or
 *  double-quoted with escapes when it holds a character a single-quoted scalar cannot carry. */
function v2String(s: string, forceQuote = false): string {
  if (new RegExp(V2_ESCAPED_CHARS.source).test(s)) {
    return `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(V2_ESCAPED_CHARS, v2Escape)}"`;
  }
  return forceQuote || v2NeedsQuote(s) ? `'${s.replace(/'/g, "''")}'` : s;
}

function v2Scalar(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "null";
  return v2String(String(value));
}

/** A mapping key: a plain word as it is, anything else quoted (our reader, like YAML, reads a quoted key as the string). */
function v2Key(key: string): string {
  return v2String(key, !(PLAIN_KEY.test(key) && !V2_WORDS.test(key) && !V2_NUMBERS.test(key)));
}

/** One value on one line: a scalar or an empty `[]` / `{}`; null when it needs a block. */
function v2Inline(value: unknown): string | null {
  if (Array.isArray(value)) return value.length === 0 ? "[]" : null;
  if (value && typeof value === "object") return Object.keys(value as object).length === 0 ? "{}" : null;
  return v2Scalar(value);
}

/**
 * A mapping or sequence as block YAML at `pad` spaces: keys sorted, a list in a list as `- - a`, an object in a list
 * as `- k: v`, `[]` and `{}` where a collection is empty. Standard YAML 1.2, so any reader takes it.
 */
function v2Block(value: unknown, pad: number): string[] {
  const sp = " ".repeat(pad);
  const out: string[] = [];
  if (Array.isArray(value)) {
    for (const item of value) {
      const inline = v2Inline(item);
      if (inline !== null) {
        out.push(`${sp}- ${inline}`);
        continue;
      }
      const sub = v2Block(item, pad + 2);
      out.push(`${sp}- ${sub[0]!.slice(pad + 2)}`, ...sub.slice(1));
    }
    return out;
  }
  const obj = value as Record<string, unknown>;
  for (const key of Object.keys(obj).sort()) {
    const inline = v2Inline(obj[key]);
    if (inline !== null) out.push(`${sp}${v2Key(key)}: ${inline}`);
    else out.push(`${sp}${v2Key(key)}:`, ...v2Block(obj[key], pad + 2));
  }
  return out;
}

/** Top-level `key: value` lines in the order given. */
function v2Lines(entries: Array<[string, unknown]>): string {
  let out = "";
  for (const [key, value] of entries) {
    const inline = v2Inline(value);
    out += inline !== null ? `${v2Key(key)}: ${inline}\n` : `${v2Key(key)}:\n${v2Block(value, 2).join("\n")}\n`;
  }
  return out;
}

/** A note's format 2 frontmatter, without the `---` fences. A sidecar (`alwaysExtension`) always names its extension. */
function emitFrontmatterV2(note: PortableNote, alwaysExtension: boolean): string {
  const entries: Array<[string, unknown]> = [];
  const fields = note.metadata ?? {};
  const keyed = Object.keys(fields).map((field) => [v2FieldKey(field), field] as const).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  for (const [key, field] of keyed) entries.push([key, fields[field]]);
  if (note.tags && note.tags.length > 0) entries.push([V2_TAGS_KEY, [...note.tags].sort()]);
  const own: Record<string, unknown> = { id: note.id, created_at: note.created_at };
  if (note.path) own.path = note.path;
  if (alwaysExtension || (note.extension && note.extension !== "md")) own.extension = note.extension ?? "md";
  if (note.links && note.links.length > 0) own.links = note.links;
  if (note.attachments && note.attachments.length > 0) own.attachments = note.attachments;
  if (note.updated_at) own.updated_at = note.updated_at;
  entries.push([V2_BLOCK_KEY, own]);
  return v2Lines(entries);
}

/**
 * A format 2 frontmatter object in the format 1 shape the importer works from: the `parachute:` block's keys at the
 * top, `tags` as they are, every other key a record field (a reserved name un-escaped) under `metadata`.
 */
function decodeFrontmatterV2(fm: Record<string, unknown>): Record<string, unknown> {
  const block = fm[V2_BLOCK_KEY];
  const own = block && typeof block === "object" && !Array.isArray(block) ? block as Record<string, unknown> : {};
  const metadata: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fm)) {
    if (key === V2_TAGS_KEY || key === V2_BLOCK_KEY) continue;
    metadata[v2FieldFromKey(key)] = value;
  }
  return {
    ...own,
    ...(fm[V2_TAGS_KEY] !== undefined ? { tags: fm[V2_TAGS_KEY] } : {}),
    ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
  };
}

/** Format 3 frontmatter (Schema 34 §2.7): `types:`, `tags:` (plain labels only), flat fields, and `parachute:` block. */
function emitFrontmatterV3(note: PortableNote, alwaysExtension: boolean, format: ExportFormat = 3): string {
  const entries: Array<[string, unknown]> = [];
  const types = (note.types ?? []).length > 0 ? [...new Set(note.types)].sort() : [];
  const typeSet = new Set(types);
  const plainTags = (note.tags ?? []).filter((t) => !typeSet.has(t));
  if (types.length > 0) entries.push([V3_TYPES_KEY, types]);
  if (plainTags.length > 0) entries.push([V2_TAGS_KEY, [...new Set(plainTags)].sort()]);
  const fields = note.metadata ?? {};
  const keyed = Object.keys(fields)
    .map((field) => [v3FieldKey(field), field] as const)
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  for (const [key, field] of keyed) entries.push([key, fields[field]]);
  const own: Record<string, unknown> = { id: note.id, created_at: note.created_at };
  if (note.path) own.path = note.path;
  if (alwaysExtension || (note.extension && note.extension !== "md")) own.extension = note.extension ?? "md";
  if (format >= 4) {
    const map = directLinksMap(note.direct_links ?? []);
    if (map) own.links = map;
    if (note.link_scopes && note.link_scopes.length > 0) own.link_scopes = note.link_scopes;
  } else if (note.links && note.links.length > 0) own.links = note.links;
  if (note.attachments && note.attachments.length > 0) own.attachments = note.attachments;
  if (note.updated_at) own.updated_at = note.updated_at;
  entries.push([V2_BLOCK_KEY, own]);
  return v2Lines(entries);
}

/**
 * `[[file|Title]]` (just `[[file]]` when the title says nothing more). The title is the record's first line, shown to
 * a reader and never read back, so it goes out without brackets and on one line: a first line holding `]` (a
 * wikilink, a markdown link, a task box) can't end the link early, and an importer from before R4-P0-03 reads it too.
 */
function linkWords(file: string, title?: string): string {
  const shown = title?.replace(/[[\]]/g, "").replace(/\s+/g, " ").trim();
  return shown && shown !== file ? `[[${file}|${shown}]]` : `[[${file}]]`;
}

/**
 * Read `[[file|Title]]` or `[[file]]`: the file runs to the first `|`, the title is anything up to the closing `]]`.
 * An export from before R4-P0-03 wrote the title as it stood, brackets and all, and still reads (R4-P0-03).
 */
function readLinkWords(s: string): { file: string; title?: string } | null {
  const m = /^\[\[([^|\n]+?)(?:\|([\s\S]*))?\]\]$/.exec(s.trim());
  if (!m || m[1]!.trim() === "") return null;
  return { file: m[1]!.trim(), ...(m[2] ? { title: m[2] } : {}) };
}

/** Format 4's `parachute.links`: relationship → one value, or a list when there are several (T-655 D10). */
export function directLinksMap(links: PortableDirectLink[]): Record<string, unknown> | null {
  if (links.length === 0) return null;
  const by = new Map<string, unknown[]>();
  const sorted = [...links].sort((a, b) =>
    a.relationship.localeCompare(b.relationship) || (a.href ?? a.file ?? "").localeCompare(b.href ?? b.file ?? ""));
  for (const l of sorted) {
    let value: unknown;
    const meta = l.metadata && Object.keys(l.metadata).length > 0 ? l.metadata : undefined;
    if (l.href) value = { href: l.href, ...(l.label ? { label: l.label } : {}), ...(meta ? { metadata: meta } : {}) };
    else {
      const words = linkWords(l.file ?? "", l.title);
      value = meta || l.scope ? { link: words, ...(meta ? { metadata: meta } : {}), ...(l.scope ? { scope: l.scope } : {}) } : words;
    }
    const list = by.get(l.relationship);
    if (list) list.push(value);
    else by.set(l.relationship, [value]);
  }
  const out: Record<string, unknown> = {};
  for (const [rel, values] of by) out[rel] = values.length === 1 ? values[0] : values;
  return out;
}

/** Read Format 4's `parachute.link_scopes`; an entry it can't read is left out. */
function linkScopesFrom(raw: unknown): PortableLinkScope[] {
  if (!Array.isArray(raw)) return [];
  const out: PortableLinkScope[] = [];
  for (const e of raw) {
    if (!e || typeof e !== "object") continue;
    const { via, relationship, words, scope, target } = e as Record<string, unknown>;
    if ((via === "body" || via === "field") && typeof relationship === "string" && typeof words === "string" && typeof scope === "string" && scope !== "") {
      out.push({ via, relationship, words, scope, ...(typeof target === "string" ? { target } : {}) });
    }
  }
  return out;
}

/** Read Format 4's `parachute.links` map back into links; anything it can't read is left out and named. */
export function directLinksFromMap(map: unknown, onSkip?: (relationship: string, why: string) => void): PortableDirectLink[] {
  if (!map || typeof map !== "object" || Array.isArray(map)) return [];
  const out: PortableDirectLink[] = [];
  for (const [relationship, raw] of Object.entries(map as Record<string, unknown>)) {
    for (const v of Array.isArray(raw) ? raw : [raw]) {
      if (typeof v === "string") {
        out.push({ relationship, ...(readLinkWords(v) ?? { file: v.trim() }) });
        continue;
      }
      if (!v || typeof v !== "object" || Array.isArray(v)) {
        onSkip?.(relationship, "a link is \"[[file|Title]]\", {link, metadata?} or {href, label?, metadata?}");
        continue;
      }
      const o = v as Record<string, unknown>;
      const metadata = o.metadata && typeof o.metadata === "object" && !Array.isArray(o.metadata) ? (o.metadata as Record<string, unknown>) : undefined;
      if (typeof o.href === "string") {
        // The doors' rule for an href (isExternalUri): a file:, javascript:, data: or vbscript: URI is never a link out.
        if (!isExternalUri(o.href.trim())) {
          onSkip?.(relationship, `${JSON.stringify(o.href)} is not a link out (a URI with a scheme, not javascript:, data:, vbscript: or file:)`);
          continue;
        }
        out.push({ relationship, href: o.href, ...(typeof o.label === "string" ? { label: o.label } : {}), ...(metadata ? { metadata } : {}) });
      } else if (typeof o.link === "string") {
        out.push({
          relationship, ...(readLinkWords(o.link) ?? { file: o.link.trim() }),
          ...(metadata ? { metadata } : {}), ...(typeof o.scope === "string" ? { scope: o.scope } : {}),
        });
      } else onSkip?.(relationship, "a link object names `link` or `href`");
    }
  }
  return out;
}

/** Decode a Format 3 frontmatter/sidecar object back into canonical import fields (`types`, `tags`, `metadata`, `own`). */
export function decodeFrontmatterV3(fm: Record<string, unknown>): Record<string, unknown> {
  const block = fm[V2_BLOCK_KEY];
  const own = block && typeof block === "object" && !Array.isArray(block) ? (block as Record<string, unknown>) : {};
  const metadata: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fm)) {
    if (key === V3_TYPES_KEY || key === V2_TAGS_KEY || key === V2_BLOCK_KEY) continue;
    metadata[v3FieldFromKey(key)] = value;
  }
  return {
    ...own,
    ...(fm[V3_TYPES_KEY] !== undefined ? { types: fm[V3_TYPES_KEY] } : {}),
    ...(fm[V2_TAGS_KEY] !== undefined ? { tags: fm[V2_TAGS_KEY] } : {}),
    ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
  };
}

// ---------------------------------------------------------------------------
// Frontmatter emitter (note-level)
// ---------------------------------------------------------------------------

/**
 * Build the ordered frontmatter object for a note. Only includes keys whose
 * value is non-empty (no `metadata: {}` lines, no `links: []`) so unchanged
 * vaults produce minimal diffs.
 */
function buildFrontmatter(note: PortableNote): Record<string, unknown> {
  const fm: Record<string, unknown> = {};
  fm.id = note.id;
  if (note.path) fm.path = note.path;
  // Emit only when non-default ("md") so legacy markdown-only exports
  // produce byte-identical bytes pre- and post-vault#328.
  if (note.extension && note.extension !== "md") fm.extension = note.extension;
  if (note.tags && note.tags.length > 0) fm.tags = [...note.tags].sort();
  if (note.metadata && Object.keys(note.metadata).length > 0) fm.metadata = note.metadata;
  if (note.links && note.links.length > 0) fm.links = note.links;
  if (note.attachments && note.attachments.length > 0) fm.attachments = note.attachments;
  fm.created_at = note.created_at;
  if (note.updated_at) fm.updated_at = note.updated_at;
  return fm;
}

/**
 * Emit a frontmatter-shape object using `FRONTMATTER_KEY_ORDER`: each
 * present key gets one or more lines (inline form for scalars + empty
 * collections, block form otherwise). Every line ends in `\n`. The
 * output does NOT include the `---` wrapper — that's the caller's
 * concern (only `toPortableMarkdown` wraps; `toSidecarYaml` doesn't).
 *
 * Single source of truth for the per-key emit loop shared by
 * `toPortableMarkdown` and `toSidecarYaml` (vault#330 F3 — pure
 * refactor, behavior unchanged).
 */
function emitFrontmatterKeys(fm: Record<string, unknown>): string {
  let out = "";
  for (const key of FRONTMATTER_KEY_ORDER) {
    if (!(key in fm)) continue;
    const value = fm[key];
    const inline = emitValueInline(value, 1);
    if (inline !== null) {
      out += `${key}: ${inline}\n`;
    } else {
      out += `${key}:\n`;
      const block = emitValueBlock(value, 1);
      if (block !== null) out += `${block}\n`;
    }
  }
  return out;
}

/**
 * Render a note's content-file bytes. Behavior depends on the note's
 * `extension`:
 *
 *   - Frontmatter-compatible (`.md`, `.mdx`): emits `--- <frontmatter>
 *     --- <content>`. Today's behavior, generalized to also handle MDX.
 *   - Sidecar-required (`.csv`, `.yaml`, `.json`, etc.): emits the
 *     raw content as-is (no frontmatter prepend). The metadata lives in
 *     `.parachute/notes-meta/<id>.yaml`; see `toSidecarYaml`.
 *
 * Trailing-newline: the frontmatter form ends with the content's own bytes in
 * formats 2+ (import reads them back verbatim); format 1 adds a `\n` when the
 * content lacks one. Raw content
 * form is returned verbatim — if the note's content has no trailing
 * newline, the file ends without one. Callers wanting strict
 * trailing-newline normalization (re-emit invariant) should add it
 * outside this function.
 */
export function toPortableMarkdown(note: PortableNote, format: ExportFormat = EXPORT_FORMAT_VERSION): string {
  const ext = note.extension ?? "md";
  if (!supportsInlineFrontmatter(ext)) {
    // Sidecar-required: content goes out as-is. No frontmatter, no
    // synthetic trailing newline — the file is whatever the caller
    // stored as `content`.
    return note.content;
  }
  let out = "---\n";
  out += format >= 3
    ? emitFrontmatterV3(note, false, format)
    : format === 2
      ? emitFrontmatterV2(note, false)
      : emitFrontmatterKeys(buildFrontmatter(note));
  out += "---\n";
  // Preserve content byte-for-byte in formats 2+ (which import with verbatimBody: true)
  // so export → import round-trips never append a synthetic trailing newline.
  // Format 1 retains its historical trailing newline (pinned by portable-md-golden.test.ts).
  out += note.content;
  if (format === 1 && !out.endsWith("\n")) out += "\n";
  return out;
}

/**
 * Render a note's sidecar metadata bytes (vault#328). Same key set as
 * the inline frontmatter — just lifted out of the content file. Used
 * for sidecar-required extensions (`.csv`/`.yaml`/`.json`/etc.) where
 * the content file can't host YAML. Order of keys is fixed
 * (`FRONTMATTER_KEY_ORDER`) so the sidecar bytes are byte-identical
 * across re-exports of unchanged vault state.
 *
 * Always includes the `extension` field (unlike `buildFrontmatter`,
 * which omits it for `md` to keep legacy diffs clean) — the sidecar is
 * a new artifact, the omit-default optimization buys nothing.
 */
export function toSidecarYaml(note: PortableNote, format: ExportFormat = EXPORT_FORMAT_VERSION): string {
  if (format >= 3) return emitFrontmatterV3(note, true, format);
  if (format === 2) return emitFrontmatterV2(note, true);
  // Build a "full" frontmatter — same as buildFrontmatter, but always
  // emit the extension. The sidecar's purpose is exactly to record
  // the extension that's not in the filename.
  const fm: Record<string, unknown> = {};
  fm.id = note.id;
  if (note.path) fm.path = note.path;
  fm.extension = note.extension ?? "md";
  if (note.tags && note.tags.length > 0) fm.tags = [...note.tags].sort();
  if (note.metadata && Object.keys(note.metadata).length > 0) fm.metadata = note.metadata;
  if (note.links && note.links.length > 0) fm.links = note.links;
  if (note.attachments && note.attachments.length > 0) fm.attachments = note.attachments;
  fm.created_at = note.created_at;
  if (note.updated_at) fm.updated_at = note.updated_at;

  return emitFrontmatterKeys(fm);
}

/**
 * Determine the file path for an exported portable-md note. Notes with a
 * `path` use it + their `extension`; pathless notes use
 * `_unpathed/<id>.<extension>` (no date-prefix coincidence with user
 * content). Default extension is "md" so pre-vault#328 exports produce
 * the same filenames.
 *
 * `exportVault` keeps this id-keyed name only for a pathless note whose
 * extension needs a sidecar (the sidecar finds its content file by id). A
 * pathless markdown note carries its id in its frontmatter, so the export
 * names its file after its title instead (`UnpathedNames`).
 */
export function portableExportFilePath(note: PortableNote): string {
  const ext = note.extension ?? "md";
  if (note.path) return `${note.path}.${ext}`;
  return `${UNPATHED_DIR}/${note.id}.${ext}`;
}

/** The export folder that holds the notes with no path. */
const UNPATHED_DIR = "_unpathed";

/** Max UTF-8 bytes of a pathless note's file-name stem: short enough to read,
 *  and far under the 255-byte name limit with a ` 999` suffix and extension. */
const UNPATHED_STEM_MAX_BYTES = 80;

/** Characters a filesystem, Windows or Obsidian links refuse in a file name,
 *  plus invisible format characters (zero-width space, bidi controls, BOM;
 *  not the joiners U+200C/U+200D, which emoji and some scripts need). */
const UNSAFE_NAME_CHARS = /[\u0000-\u001f\u007f/\\:*?"<>|#^[\]\u200b\u200e\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g;

/** Device names Windows refuses as a file name, with or without an extension. */
const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3])(\.|$)/i;

/**
 * The file-name stem for a pathless markdown note: its display title (the
 * first non-empty line, as the app shows it) made safe on every common
 * filesystem. Unsafe characters become spaces; leading dots go (a dot file
 * is hidden, and import skips it); trailing dots and spaces go (Windows drops
 * them); a long title is cut at a word to `UNPATHED_STEM_MAX_BYTES`. A note
 * with no text is "Untitled".
 */
export function unpathedFileStem(content: string): string {
  const clean = (s: string) => s.replace(/\s+/g, " ").replace(/^[\s.]+/, "").replace(/[\s.]+$/, "");
  let stem = clean((computeDisplayTitle(content) ?? "").normalize("NFC").replace(UNSAFE_NAME_CHARS, " "));
  if (Buffer.byteLength(stem) > UNPATHED_STEM_MAX_BYTES) {
    let cut = "";
    for (const ch of stem) {
      if (Buffer.byteLength(cut + ch) > UNPATHED_STEM_MAX_BYTES) break;
      cut += ch;
    }
    const lastSpace = cut.lastIndexOf(" ");
    const midWord = stem[cut.length] !== " " && lastSpace > 0;
    stem = clean(midWord ? cut.slice(0, lastSpace) : cut);
  }
  if (stem === "") return "Untitled";
  return stem.replace(WINDOWS_RESERVED_NAME, "$1_$2");
}

/** Case- and normalization-insensitive identity of an export file name: two
 *  names with the same key are one file on macOS and Windows, so an export
 *  unpacked there must never hold both. */
function fileNameKey(relPath: string): string {
  return relPath.normalize("NFC").toLowerCase();
}

/**
 * Chooses the file of each pathless markdown note in one export run:
 * `_unpathed/<title>.md`, or `<title> 2.md`, `<title> 3.md`… when another
 * note already holds that name. A name is held by a note claimed earlier in
 * this run, by a pathed note whose path falls under `_unpathed/` (reserved up
 * front, so it wins even if it is written later), or by a file an earlier
 * export left in the destination (for an `--since` export or the git mirror,
 * which re-export into the same folder) — so a write never replaces another
 * note's file. A file whose id can't be read holds its name too. A note gets
 * the first name free for it, so a re-export converges on the names a fresh
 * export gives; when that is one of its own earlier files, the earlier
 * spelling is reused (on a case-insensitive disk they are one file).
 *
 * When the name changes, the note's earlier files under `_unpathed/`
 * (including an id-named one from before titles were used) are returned by
 * `staleFiles` for removal, so the folder keeps one file per note. Import
 * reads each note's id and path from its frontmatter, never from the name.
 */
class UnpathedNames {
  /** Name key → id of the note holding it (null: a file with no readable id). */
  private readonly holders = new Map<string, string | null>();
  /** Name key → id of the note written there in this run. */
  private readonly writtenBy = new Map<string, string>();
  /** Note id → its files under `_unpathed/` from an earlier export. */
  private readonly earlier = new Map<string, string[]>();
  /** Names claimed in this run, and per stem the lowest suffix not yet
   *  claimed, so N notes with one title cost O(N), not O(N²). */
  private readonly claimed = new Set<string>();
  private readonly lowestUnclaimed = new Map<string, number>();
  /** Notes whose earlier file a pathed note's path now takes. */
  readonly displaced = new Set<string>();

  constructor(earlierFiles: Array<{ relPath: string; id: string | null }>, reserved: Array<{ relPath: string; id: string }>) {
    for (const f of earlierFiles) {
      this.holders.set(fileNameKey(f.relPath), f.id);
      if (f.id !== null) this.earlier.set(f.id, [...(this.earlier.get(f.id) ?? []), f.relPath]);
    }
    for (const r of reserved) {
      const key = fileNameKey(r.relPath);
      const prior = this.holders.get(key);
      if (prior && prior !== r.id) this.displaced.add(prior);
      this.holders.set(key, r.id);
    }
  }

  /** The file for a pathless markdown note. */
  claim(note: PortableNote): string {
    const ext = note.extension ?? "md";
    const stem = unpathedFileStem(note.content);
    const name = (n: number) => `${UNPATHED_DIR}/${n === 1 ? stem : `${stem} ${n}`}.${ext}`;
    const stemKey = fileNameKey(`${stem}.${ext}`);
    const own = new Map((this.earlier.get(note.id) ?? []).map((p) => [fileNameKey(p), p]));
    for (let n = this.lowestUnclaimed.get(stemKey) ?? 1; ; n++) {
      const key = fileNameKey(name(n));
      const holder = this.holders.get(key);
      if (holder !== undefined && holder !== note.id) continue;
      this.holders.set(key, note.id);
      this.claimed.add(key);
      let low = this.lowestUnclaimed.get(stemKey) ?? 1;
      while (this.claimed.has(fileNameKey(name(low)))) low++;
      this.lowestUnclaimed.set(stemKey, low);
      return own.get(key) ?? name(n);
    }
  }

  /** Record that note `id` was written at `relPath` (pathed notes too). */
  written(relPath: string, id: string): void {
    const key = fileNameKey(relPath);
    if (key.startsWith(`${UNPATHED_DIR}/`)) this.writtenBy.set(key, id);
  }

  /** Note `id`'s earlier files to remove now it is written at `relPath`: not
   *  that file (compared by key: on a case-insensitive disk `Ideas.md` written
   *  over `ideas.md` is one file), and not a file another note wrote over in
   *  this run (a pathed note under `_unpathed/`). */
  staleFiles(id: string, relPath: string): string[] {
    const writtenKey = fileNameKey(relPath);
    const stale = (this.earlier.get(id) ?? []).filter((p) => {
      const key = fileNameKey(p);
      return key !== writtenKey && (this.writtenBy.get(key) ?? id) === id;
    });
    for (const p of stale) {
      if (this.holders.get(fileNameKey(p)) === id) this.holders.delete(fileNameKey(p));
    }
    this.earlier.delete(id);
    return stale;
  }
}

/** Export-root-relative sidecar path of an attachment's binary. */
function attachmentSidecarPath(att: { id: string; path: string }): string {
  return join(SIDECAR_DIR, "attachments", att.id, basename(att.path));
}

/**
 * The markdown link target, from the note file at export-relative
 * `noteRelPath`, to an attachment's sidecar file. Each segment is
 * percent-encoded (and `(`/`)` too) so the target is one CommonMark link
 * destination; a reader decodes it back to the file path.
 */
function relativeAttachmentTarget(noteRelPath: string, att: { id: string; path: string }): string {
  const sidecar = attachmentSidecarPath(att).split(pathSep).join("/");
  return posix
    .relative(posix.dirname(posix.normalize(noteRelPath)), sidecar)
    .split("/")
    .map((s) => encodeURIComponent(s).replace(/[()]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`))
    .join("/");
}

/** Whether a note of this extension gets its attachment links swapped. */
function hasMarkdownBody(extension: string | undefined): boolean {
  return supportsInlineFrontmatter(extension ?? "md");
}

/**
 * Export side of {@link PortableAttachmentRef.body_link}. In a markdown body,
 * every `](/api/storage/<att.path>)` of an attachment whose binary was
 * written becomes `](<relative sidecar target>)`, and that attachment's ref
 * records the target. An attachment is left as stored when the body has no
 * storage link to it, or already holds its target (a link typed by hand,
 * which the import could not tell from a rewritten one). So every occurrence
 * of a recorded target in the exported body is one the export wrote.
 */
function withRelativeAttachmentLinks(
  note: PortableNote,
  noteRelPath: string,
  writtenIds: ReadonlySet<string>,
): PortableNote {
  if (!note.attachments || !hasMarkdownBody(note.extension)) return note;
  let content = note.content;
  let changed = false;
  const attachments = note.attachments.map((att) => {
    if (!writtenIds.has(att.id)) return att;
    const from = `](${STORAGE_URL_PREFIX}${att.path})`;
    const target = relativeAttachmentTarget(noteRelPath, att);
    if (!content.includes(from) || content.includes(`](${target})`)) return att;
    content = content.split(from).join(`](${target})`);
    changed = true;
    return { ...att, body_link: target };
  });
  return changed ? { ...note, content, attachments } : note;
}

/**
 * Import side of {@link PortableAttachmentRef.body_link}: in a markdown body,
 * each recorded target becomes the storage link again. Only a target shaped
 * like one the export writes for that attachment (`../` steps, then its
 * sidecar path) counts. The export-only key is dropped from every ref so it
 * never reaches an attachment row. Exported for the git-history import,
 * which reads export bytes itself.
 */
export function fromExportedAttachmentLinks(
  content: string,
  attachments: unknown[],
  extension: string | undefined,
): { content: string; attachments: unknown[] } {
  const markdown = hasMarkdownBody(extension);
  let out = content;
  const refs = attachments.map((att) => {
    if (!att || typeof att !== "object" || !("body_link" in att)) return att;
    const { body_link, ...ref } = att as Record<string, unknown>;
    const { id, path } = ref;
    if (
      markdown && typeof body_link === "string" && typeof id === "string" && typeof path === "string" &&
      id !== "" && path !== "" && isRelativeAttachmentTarget(body_link, { id, path })
    ) {
      out = out.split(`](${body_link})`).join(`](${STORAGE_URL_PREFIX}${path})`);
    }
    return ref;
  });
  return { content: out, attachments: refs };
}

/** Whether `target` is {@link relativeAttachmentTarget} of `att` from a note
 *  file at some depth: zero or more `../`, then the encoded sidecar path. */
function isRelativeAttachmentTarget(target: string, att: { id: string; path: string }): boolean {
  const sidecar = relativeAttachmentTarget("note.md", att);
  return target.endsWith(sidecar) && /^(\.\.\/)*$/.test(target.slice(0, target.length - sidecar.length));
}

// ---------------------------------------------------------------------------
// Pull-from-store: build PortableNote shapes
// ---------------------------------------------------------------------------

/**
 * Convert a store `Note` + its typed `Link`s + `Attachment`s into the
 * PortableNote shape. Wikilinks are excluded from the `links` block —
 * they're recoverable from the content text on import. Stable orderings:
 * tags alpha-sorted; links sorted by `(relationship, target)`; attachments
 * sorted by `id`.
 */
export async function noteToPortable(
  note: Note,
  store: Store,
  excludeNote?: (note: Note) => boolean,
): Promise<PortableNote> {
  // Typed links only (exclude wikilink — that's the content's job).
  const allLinks = await store.getLinks(note.id, { direction: "outbound" });
  const visibleLinks: typeof allLinks = [];
  for (const l of allLinks) {
    if (l.relationship === "wikilink") continue;
    if (excludeNote) {
      const target = await store.getNote(l.targetId);
      if (target && excludeNote(target)) continue;
    }
    visibleLinks.push(l);
  }
  const typedLinks: PortableLink[] = visibleLinks
    .map((l) => ({
      target: l.targetId,
      relationship: l.relationship,
      ...(l.metadata && Object.keys(l.metadata).length > 0 ? { metadata: l.metadata } : {}),
    }))
    .sort((a, b) =>
      a.relationship.localeCompare(b.relationship) || a.target.localeCompare(b.target),
    );

  // Format 4 (T-655 D10): the record's own links, in every state, from its direct rows only. Its body's and fields'
  // links come back from its text and fields on import, so they aren't written twice.
  const rows = store.db.prepare(
    "SELECT relationship, written, state, target_id, scope, metadata FROM links WHERE source_id = ? AND via = 'direct'",
  ).all(note.id) as { relationship: string; written: string; state: string; target_id: string | null; scope: string | null; metadata: string | null }[];
  const directLinks: PortableDirectLink[] = [];
  for (const r of rows) {
    let metadata: Record<string, unknown> | undefined;
    try {
      const m = JSON.parse(r.metadata ?? "{}");
      if (m && typeof m === "object" && !Array.isArray(m) && Object.keys(m).length > 0) metadata = m;
    } catch {}
    if (r.state === "external") {
      const label = typeof metadata?.label === "string" ? (metadata.label as string) : undefined;
      if (metadata && label !== undefined) {
        const { label: _l, ...rest } = metadata;
        metadata = Object.keys(rest).length > 0 ? rest : undefined;
      }
      directLinks.push({ relationship: r.relationship, href: r.written, ...(label ? { label } : {}), ...(metadata ? { metadata } : {}) });
      continue;
    }
    let file = r.written;
    let title: string | undefined;
    if (r.state === "bound" && r.target_id) {
      const target = await store.getNote(r.target_id);
      if (target && excludeNote?.(target)) continue;
      if (target) {
        file = target.path ?? target.id;
        title = computeDisplayTitle(target.content) ?? undefined;
        if (!title && target.path) title = target.path.split("/").pop();
      }
    }
    directLinks.push({ relationship: r.relationship, file, ...(title ? { title } : {}), ...(metadata ? { metadata } : {}), ...(r.scope ? { scope: r.scope } : {}) });
  }

  // A narrow key's body and field links: which view each lives in (the link comes back from the text or field).
  const linkScopes = (store.db.prepare(
    "SELECT via, relationship, written, scope, COALESCE(target_id, was_id) AS target FROM links WHERE source_id = ? AND via IN ('body', 'field') AND scope IS NOT NULL ORDER BY via, relationship, text_key",
  ).all(note.id) as { via: "body" | "field"; relationship: string; written: string; scope: string; target: string | null }[])
    .map((r) => ({
      via: r.via, relationship: r.relationship, words: r.written, scope: r.scope,
      ...(r.target && hasRenamer(r.scope) ? { target: r.target } : {}),
    }));

  const atts = await store.getAttachments(note.id);
  const attachments: PortableAttachmentRef[] = atts
    .map((a) => ({
      id: a.id,
      path: a.path,
      mime_type: a.mimeType,
      ...(a.metadata && Object.keys(a.metadata).length > 0 ? { metadata: a.metadata } : {}),
    }))
    .sort((a, b) => a.id.localeCompare(b.id));

  // Default to "md" so old PR1/PR2 callers (or callers that didn't get
  // the v18 column from a fresh-DB read) keep producing identical
  // frontmatter shape.
  const extension = note.extension ?? "md";

  const result: PortableNote = {
    id: note.id,
    ...(note.path ? { path: note.path } : {}),
    content: note.content,
    ...(extension ? { extension } : {}),
    ...(note.metadata && Object.keys(note.metadata).length > 0 ? { metadata: note.metadata } : {}),
    ...(note.types && note.types.length > 0 ? { types: [...note.types].sort() } : {}),
    ...(note.tags && note.tags.length > 0 ? { tags: [...note.tags].sort() } : {}),
    ...(typedLinks.length > 0 ? { links: typedLinks } : {}),
    ...(directLinks.length > 0 ? { direct_links: directLinks } : {}),
    ...(linkScopes.length > 0 ? { link_scopes: linkScopes } : {}),
    ...(attachments.length > 0 ? { attachments } : {}),
    created_at: note.createdAt,
    ...(note.updatedAt ? { updated_at: note.updatedAt } : {}),
  };
  return result;
}

// ---------------------------------------------------------------------------
// Vault-level export
// ---------------------------------------------------------------------------

export interface ExportOptions {
  /** Output directory. Created if missing; existing files overwritten. */
  outDir: string;
  /** Vault name for the sidecar's `vault.yaml`. Defaults to "default". */
  vaultName?: string;
  /** Vault description (free text) for the sidecar's `vault.yaml`. */
  vaultDescription?: string;
  /** Incremental: only export notes with `updated_at >= since`. */
  since?: string;
  /** Override `exported_at` timestamp (test seam — keeps re-export byte-equiv). */
  exportedAt?: string;
  /**
   * Absolute path to the vault's assets directory (where attachment
   * bytes live, one file per `attachments.path` row). When set, attachment
   * binaries are copied into `<outDir>/.parachute/attachments/<id>/<basename>`
   * alongside the frontmatter reference. When unset, attachment refs are
   * still emitted but the binaries stay where they are — useful for
   * partial exports / git-projection where only the markdown is checked
   * in. The CLI computes this via `src/routes.ts:assetsDir(vault)`; core
   * stays pure (no dep on server-side path resolution).
   */
  assetsDir?: string;
  /**
   * Override the filesystem case-sensitivity probe (vault#327). Pass
   * `false` to force the case-insensitive code path (with auto-
   * disambiguation) regardless of the real filesystem; pass `true` to
   * force the case-sensitive code path. Test seam — lets the round-trip
   * suite exercise both branches on whatever FS the test happens to
   * run on. When unset (the production default), the probe runs.
   */
  caseSensitiveOverride?: boolean;
  /**
   * Strict mode for case-collision handling on case-insensitive
   * filesystems (vault#327 Phase 2). When `true`, the first detected
   * collision aborts the export by throwing a `CaseCollisionError`
   * naming every colliding path. When `false` (the default), the
   * existing lossless behavior is preserved — the colliding note is
   * written to a disambiguated filename (`<base>__<id-short>.<ext>`)
   * and recorded in `ExportStats.disambiguated_paths`.
   *
   * Use `true` for one-shot CLI flows where the operator wants to be
   * forced to fix the source-of-truth (rename one of the colliding
   * notes in the vault before re-exporting). Leave `false` for
   * long-running watch / mirror loops where a hard failure mid-loop
   * would block the operator's actual work.
   */
  failOnCaseCollision?: boolean;
  /** Export format (default 3, schema 34). 1 is the 0.9.0 layout, 2 the flat-fields one; see {@link ExportFormat}. A whole-vault export only. */
  format?: ExportFormat;
}

/**
 * Thrown by `exportVaultToDir` when `failOnCaseCollision: true` is set
 * and the export detects two-or-more notes whose paths differ only by
 * case on a case-insensitive filesystem (vault#327).
 *
 * The error names every colliding path (full N-way group, not just
 * the first pair) so the operator can audit the whole set in one
 * pass. Caller catches by type and surfaces `.collisions` for a
 * clean error report:
 *
 * ```ts
 * try {
 *   await exportVaultToDir(store, { ..., failOnCaseCollision: true });
 * } catch (err) {
 *   if (err instanceof CaseCollisionError) {
 *     for (const group of err.collisions) {
 *       console.error(`collision: ${group.map((g) => g.path).join(", ")}`);
 *     }
 *   }
 * }
 * ```
 */
export class CaseCollisionError extends Error {
  /**
   * Each entry is one collision group — every note that shares the same
   * lowercased `(path, extension)` slot. Two notes per group is the
   * common case; three-or-more (`Foo.md` + `foo.md` + `FOO.md`) is rare
   * but supported. Notes are listed in the order they were encountered
   * during the export walk (deterministic — `queryNotes` sorts ASC).
   */
  readonly collisions: Array<Array<{ note_id: string; path: string; extension: string }>>;
  constructor(collisions: CaseCollisionError["collisions"]) {
    const lines: string[] = [
      "Export failed: case-collision detected on case-insensitive filesystem.",
      "The following notes have paths that differ only by case:",
    ];
    // Separate distinct collision groups with `  ---` so operators
    // reading the error in a terminal can tell where one (Foo.md /
    // foo.md) pair ends and the next (Bar.md / bar.md) begins. Without
    // a separator, multi-group output runs together as an unbroken
    // bullet list. vault#350.
    collisions.forEach((group, idx) => {
      if (idx > 0) lines.push("  ---");
      for (const entry of group) {
        lines.push(`  - ${entry.path}.${entry.extension} (note id: ${entry.note_id})`);
      }
    });
    lines.push(
      "Rename one of them in the vault before re-exporting, or run from a case-sensitive filesystem.",
    );
    super(lines.join("\n"));
    this.name = "CaseCollisionError";
    this.collisions = collisions;
  }
}

// ---------------------------------------------------------------------------
// Export sink — the destination seam (Phase-1 shared-core, cloud design §4)
// ---------------------------------------------------------------------------

/** Result of a sink write: `ok`, or a refusal the engine records as a skip
 *  (path-traversal, missing source) and surfaces in `ExportStats` without
 *  aborting the whole export. */
export type SinkWriteResult = { ok: true } | { ok: false; reason: string };

/**
 * Where an export's bytes land. `exportVault` (the engine) owns every
 * format, ordering, case-collision and since-filter decision and asks the
 * sink only to persist bytes — so a Durable-Object/R2 backend plugs a
 * key-value sink in behind the same engine (cloud design §4/§5). The
 * `caseSensitive` flag lets a key-addressed sink opt out of the
 * disambiguation path; `attachmentsEnabled` gates binary copies.
 */
export interface ExportSink {
  /** Whether the destination namespace distinguishes filenames by case.
   *  The fs sink probes the real filesystem (macOS/Windows default to
   *  case-insensitive); a key-addressed sink (R2/DO) is always true. */
  readonly caseSensitive: boolean;
  /** Whether attachment binaries are copied. The fs sink enables this only
   *  when an `assetsDir` is wired; markdown-only exports still emit the
   *  frontmatter refs but leave the binaries in place. */
  readonly attachmentsEnabled: boolean;
  /** Persist a UTF-8 text document at export-root-relative `relPath`,
   *  creating any parent structure. */
  writeText(relPath: string, content: string): SinkWriteResult;
  /** Copy one attachment binary into the export. `srcRelPath` is relative
   *  to the attachment source (fs: `assetsDir`); `destRelPath` is export-
   *  root-relative. Only called when `attachmentsEnabled`. */
  copyAttachment(srcRelPath: string, destRelPath: string): SinkWriteResult;
  /** Optional, for a destination that may already hold an earlier export
   *  (the fs sink: `--since` exports and the git mirror write into the same
   *  folder). The `.md`/`.mdx` files directly under export-root-relative
   *  `dir`, as `dir/<name>`, each with its frontmatter `id` (null when it has
   *  none or can't be read). A sink that always starts empty (cloud's tar)
   *  leaves this and `removeText` out. */
  listNoteFiles?(dir: string): Array<{ relPath: string; id: string | null }>;
  /** Optional: remove a note file an earlier export wrote at `relPath`. */
  removeText?(relPath: string): SinkWriteResult;
}

/**
 * Filesystem `ExportSink` — the bun backend. Reproduces the pre-seam
 * on-disk layout byte-for-byte (pinned by `portable-md-golden.test.ts`).
 * Owns the case-sensitivity probe, the path-traversal guards (a note whose
 * `path` escapes the export root is refused, never written off-tree), and
 * attachment source resolution against `assetsDir`.
 *
 * Every guard resolves against the export root: keeping a write inside the
 * export dir is the security property (the pre-seam per-subtree checks were
 * belt-and-suspenders — a ULID sidecar id or a `basename()`-ed attachment
 * name can't escape a subtree without also escaping the root).
 */
export class FsExportSink implements ExportSink {
  readonly caseSensitive: boolean;
  readonly attachmentsEnabled: boolean;
  private readonly root: string;
  private readonly rootResolved: string;
  private readonly assetsDirResolved?: string;

  constructor(opts: { outDir: string; assetsDir?: string; caseSensitiveOverride?: boolean }) {
    this.root = opts.outDir;
    mkdirSync(this.root, { recursive: true });
    const sidecar = join(this.root, SIDECAR_DIR);
    mkdirSync(sidecar, { recursive: true });
    // Definition folders (`schemas/`, or `types/` and `tags/`) are made by their first write: which ones an export
    // has depends on its format, and an empty one would only be noise in a mirror.
    // attachments dir only when assetsDir is wired (caller opted in).
    if (opts.assetsDir) {
      mkdirSync(join(sidecar, "attachments"), { recursive: true });
      this.assetsDirResolved = resolvePath(opts.assetsDir);
    }
    this.attachmentsEnabled = !!opts.assetsDir;
    this.rootResolved = resolvePath(this.root);
    // Probe AFTER outDir exists — probeCaseSensitive writes a tempfile into it.
    this.caseSensitive = opts.caseSensitiveOverride ?? probeCaseSensitive(this.root);
  }

  writeText(relPath: string, content: string): SinkWriteResult {
    const full = join(this.root, relPath);
    const fullResolved = resolvePath(full);
    if (!isWithinDir(fullResolved, this.rootResolved)) {
      return {
        ok: false,
        reason: `path-traversal: resolved write target "${fullResolved}" escapes export root "${this.rootResolved}"`,
      };
    }
    // Belt for already-poisoned vaults (vault#589 / FIX 2). A NUL-in-path note
    // resolves WITHIN the export root (passing the traversal guard above) but
    // then makes `writeFileSync` throw ("path contains null byte") — an
    // uncaught throw here would abort the ENTIRE export, so one bad note breaks
    // backup for every note. Any fs failure (NUL, EACCES, ENAMETOOLONG, …)
    // becomes a skip-with-reason the caller records as a `skipped_notes` stat +
    // a warning, exactly like the traversal skip, so the rest of the vault
    // still exports.
    try {
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, content);
    } catch (err) {
      return {
        ok: false,
        reason: `fs write failed for "${relPath}": ${(err as Error)?.message ?? String(err)}`,
      };
    }
    return { ok: true };
  }

  listNoteFiles(dir: string): Array<{ relPath: string; id: string | null }> {
    const full = join(this.root, dir);
    if (!isWithinDir(resolvePath(full), this.rootResolved) || !existsSync(full)) return [];
    const out: Array<{ relPath: string; id: string | null }> = [];
    for (const entry of readdirSync(full)) {
      if (entry.startsWith(".") || !supportsInlineFrontmatter(extname(entry).slice(1))) continue;
      const file = join(full, entry);
      let id: string | null = null;
      try {
        if (!statSync(file).isFile()) continue;
        const fmId = frontmatterId(file);
        if (typeof fmId === "string" && fmId.trim() !== "") id = fmId;
      } catch {
        // Unreadable: listed with no id, so it holds its name and is never removed.
      }
      out.push({ relPath: `${dir}/${entry}`, id });
    }
    return out;
  }

  removeText(relPath: string): SinkWriteResult {
    // Resolve through symlinks before deleting (as `pruneOrphans` does): a
    // linked folder inside the export must not lead a removal off-tree.
    try {
      const real = realpathSync(join(this.root, relPath));
      if (!isWithinDir(real, realpathSync(this.root))) {
        return { ok: false, reason: `"${real}" is outside the export root (symlink?); not removed` };
      }
      rmSync(real, { force: true });
    } catch (err) {
      return { ok: false, reason: `fs remove failed for "${relPath}": ${(err as Error)?.message ?? String(err)}` };
    }
    return { ok: true };
  }

  copyAttachment(srcRelPath: string, destRelPath: string): SinkWriteResult {
    // attachmentsEnabled guarantees assetsDirResolved is set.
    const assetsDirResolved = this.assetsDirResolved!;
    const srcResolved = resolvePath(join(assetsDirResolved, srcRelPath));
    if (!isWithinDir(srcResolved, assetsDirResolved)) {
      return {
        ok: false,
        reason: `path-traversal: source "${srcResolved}" escapes assetsDir "${assetsDirResolved}"`,
      };
    }
    if (!existsSync(srcResolved)) {
      return { ok: false, reason: `source file missing at "${srcResolved}"` };
    }
    const destFull = join(this.root, destRelPath);
    const destResolved = resolvePath(destFull);
    if (!isWithinDir(destResolved, this.rootResolved)) {
      return {
        ok: false,
        reason: `path-traversal: dest "${destResolved}" escapes export root "${this.rootResolved}"`,
      };
    }
    // Same belt as `writeText` (vault#589 / FIX 2): a NUL/otherwise-unwritable
    // attachment dest must skip-with-reason, not abort the whole export.
    try {
      mkdirSync(dirname(destFull), { recursive: true });
      copyFileSync(srcResolved, destResolved);
    } catch (err) {
      return {
        ok: false,
        reason: `fs copy failed for "${destRelPath}": ${(err as Error)?.message ?? String(err)}`,
      };
    }
    return { ok: true };
  }
}

/** The keys a file's frontmatter (or a sidecar) holds about the note itself: `id`, `path`, `extension`… A format 2 or
 *  3 file keeps them under `parachute:`, where a top-level `id` is a record field; a format 1 file at the top. */
function ownKeysOf(fm: Record<string, unknown>): Record<string, unknown> {
  const own = fm[V2_BLOCK_KEY];
  return own && typeof own === "object" && !Array.isArray(own) && "id" in own ? (own as Record<string, unknown>) : fm;
}

/** The frontmatter `id` of a note file, reading only its head when the
 *  frontmatter closes there (the git mirror lists `_unpathed/` on every flush). */
function frontmatterId(file: string): unknown {
  const head = Buffer.alloc(16 * 1024);
  const fd = openSync(file, "r");
  let read: number;
  try {
    read = readSync(fd, head, 0, head.length, 0);
  } finally {
    closeSync(fd);
  }
  const idOf = (fm: Record<string, unknown>): unknown => ownKeysOf(fm).id;
  const fromHead = idOf(parseFrontmatter(head.subarray(0, read).toString("utf-8")).frontmatter);
  if (fromHead !== undefined || read < head.length) return fromHead;
  return idOf(parseFrontmatter(readFileSync(file, "utf-8")).frontmatter);
}

/** Note-iteration batch size for the export walk — bounds the working set so
 *  a large vault never materializes its whole corpus at once (the pre-seam
 *  full `limit: 1_000_000` load was the flagged memory-spike hazard). */
const EXPORT_BATCH_SIZE = 500;

/**
 * Iterate every note in `(created_at ASC, id ASC)` order — the exact order
 * the pre-seam `queryNotes({ sort: "asc", limit: 1_000_000 })` produced — in
 * batches of `EXPORT_BATCH_SIZE`, so the export streams instead of
 * materializing the full corpus. Windowing uses `limit`/`offset`, not the
 * opaque cursor: the cursor path forces `updated_at` ordering, which would
 * change which of two case-colliding notes keeps the plain filename (that
 * choice is order-pinned by tests). A `(created_at, id)` keyset predicate
 * isn't on the Store API surface; if offset re-scan cost ever bites on a
 * very large vault that's a follow-up — the memory hazard the refactor
 * targets is already closed by the windowing.
 */
async function* iterateAllNotes(store: Store): AsyncGenerator<Note> {
  let offset = 0;
  for (;;) {
    const batch = await store.queryNotes({ sort: "asc", limit: EXPORT_BATCH_SIZE, offset });
    for (const note of batch) yield note;
    if (batch.length < EXPORT_BATCH_SIZE) break;
    offset += EXPORT_BATCH_SIZE;
  }
}

/** A file-name stem from a path's last segment: unsafe characters become spaces, dots and spaces are trimmed at the
 *  ends, Windows device names are escaped, and a long name is cut. Empty when nothing is left. */
function safeFileStem(raw: string): string {
  const clean = (t: string) => t.replace(/\s+/g, " ").replace(/^[\s.]+/, "").replace(/[\s.]+$/, "");
  let stem = clean(raw.normalize("NFC").replace(UNSAFE_NAME_CHARS, " "));
  let cut = "";
  for (const ch of stem) {
    if (Buffer.byteLength(cut + ch) > UNPATHED_STEM_MAX_BYTES) break;
    cut += ch;
  }
  stem = clean(cut);
  return stem === "" ? "" : stem.replace(WINDOWS_RESERVED_NAME, "$1_$2");
}

/**
 * Format 2's file for each body-less typed markdown record: `<type>/<YYYY-MM>/<name>.md`, the type its first type (a
 * type named `a/b` is the folder `a/b`), the month its `created_at`, the name its path's last segment (its id when it
 * has no path). The record's own path rides in `parachute.path`, so the folder is only a place to look. A name another
 * note's file holds gets ` 2`, ` 3`… Every other note keeps the place format 1 gives it. Whole-vault: the claim is
 * made over every note, in `(created_at, id)` order, so two runs name a file the same.
 */
async function planFormat2Layout(store: Store, excludeNote?: (note: Note) => boolean): Promise<Map<string, string>> {
  const held = new Set<string>();
  // Only what the claim needs is kept, not the notes: a vault of records is mostly body-less.
  const moving: Array<{ id: string; type: string; createdAt: string; path?: string; ext: string }> = [];
  for await (const note of iterateAllNotes(store)) {
    if (excludeNote?.(note)) continue;
    const ext = note.extension ?? "md";
    if (supportsInlineFrontmatter(ext) && note.content.trim() === "" && (note.types?.[0] ?? "") !== "") {
      moving.push({ id: note.id, type: [...note.types!].sort()[0]!, createdAt: note.createdAt, path: note.path, ext });
    } else if (note.path) held.add(fileNameKey(`${note.path}.${ext}`));
  }
  const out = new Map<string, string>();
  // Per wanted name, the next number to try: records that share a name cost one probe each, not one per record before them.
  const nextTry = new Map<string, number>();
  for (const note of moving) {
    const type = note.type.split("/").map(safeFileStem).filter((p) => p !== "").join("/") || "untyped";
    const month = /^\d{4}-\d{2}/.test(note.createdAt) ? note.createdAt.slice(0, 7) : "undated";
    const stem = (note.path ? safeFileStem(note.path.split("/").pop()!) : "") || note.id;
    const base = `${type}/${month}/${stem}`;
    const baseKey = fileNameKey(`${base}.${note.ext}`);
    let n = nextTry.get(baseKey) ?? 1;
    let rel: string;
    do {
      rel = `${n === 1 ? base : `${base} ${n}`}.${note.ext}`;
      n++;
    } while (held.has(fileNameKey(rel)));
    nextTry.set(baseKey, n);
    held.add(fileNameKey(rel));
    out.set(note.id, rel);
  }
  return out;
}

/** Engine-level export options — the subset of `ExportOptions` that isn't
 *  fs-sink-specific (`outDir`/`assetsDir`/`caseSensitiveOverride` are owned
 *  by `FsExportSink`). */
export interface ExportEngineOptions {
  vaultName?: string;
  vaultDescription?: string;
  since?: string;
  exportedAt?: string;
  failOnCaseCollision?: boolean;
  format?: ExportFormat;
  /** Optional note exclusion predicate (T-641 K2: hide withheld skills from export). */
  excludeNote?: (note: Note) => boolean;
}

/**
 * Sink-agnostic export engine (Phase-1 shared-core, cloud design §4). Walks
 * the vault in bounded batches and drives an `ExportSink`: `exportVaultToDir`
 * wires the fs backend; a DO/R2 backend supplies its own sink. All format,
 * ordering, case-collision and since-filter policy lives here — the sink only
 * persists bytes, so the two runtimes stay byte-identical by construction.
 */
export async function exportVault(
  store: Store,
  sink: ExportSink,
  opts: ExportEngineOptions = {},
): Promise<ExportStats> {
  const format: ExportFormat = opts.format ?? EXPORT_FORMAT_VERSION;
  if (format !== 1 && format !== 2 && format !== 3 && format !== 4) {
    throw new Error(`export format ${String(format)} is not one this program writes (1, 2, 3 or 4)`);
  }
  if (format === 2 && opts.since) {
    throw new Error("export format 2 is a whole vault export: a moved record's old file would stay behind, so --since is not offered");
  }
  const excludeNote = opts.excludeNote;
  const layout = format === 2 ? await planFormat2Layout(store, excludeNote) : new Map<string, string>();

  // 1. vault.yaml — vault meta + export format version. Trailing
  // export-time timestamp is the one place where re-exports legitimately
  // produce different bytes; callers wanting byte-equiv re-export pass
  // `exportedAt` explicitly (tests do).
  // The vault's id goes out with an export of a vault that has had records, live or deleted (made then, if it has none
  // yet), the same test an import's "fresh" uses. A never-used vault's export makes none, so a restore into that vault
  // later still takes its backup's id.
  const exportId = format < 4 ? null : vaultHasBeenUsed(store.db) ? vaultId(store.db) : storedVaultId(store.db);
  const vaultMeta: PortableVaultMeta = {
    export_format_version: format,
    exported_at: opts.exportedAt ?? new Date().toISOString(),
    ...(exportId ? { vault_id: exportId } : {}),
    ...(opts.vaultName ? { name: opts.vaultName } : {}),
    ...(opts.vaultDescription ? { description: opts.vaultDescription } : {}),
  };
  // The manifest is STRUCTURAL, not per-note: a portable-md export WITHOUT its
  // `.parachute/vault.yaml` is unusable — restore (`importPortableVault`), CLI
  // autodetect, and mirror-import all hard-reject a dir that lacks it. So the
  // skip-with-warn belt that hardens per-note writes (vault#589 / FIX 2b) is
  // exactly WRONG here: a discarded `{ok:false}` would produce a manifest-less
  // "success" — a silently-broken backup. Fail LOUDLY instead. (Per-note
  // content/attachment writes below stay skip-with-warn — one poisoned note
  // must not abort the whole export.)
  const manifestPath = join(SIDECAR_DIR, "vault.yaml");
  const manifestWrite = sink.writeText(manifestPath, emitYamlDoc(vaultMeta as unknown as Record<string, unknown>));
  if (!manifestWrite.ok) {
    throw new Error(
      `export aborted: failed to write the vault manifest "${manifestPath}": ${manifestWrite.reason}. ` +
      `A portable-md export without its manifest is unusable (restore/import hard-rejects it), so this fails loudly rather than producing a manifest-less "success".`,
    );
  }

  // 2. Definitions: types, and plain tags that carry a description. Definitions are structural — a dropped sidecar
  // silently loses a type's or tag's definition from the backup — so a write failure here fails loudly (and never
  // increments `schemasWritten` on a failed write).
  //   - Format 3 (Schema 34 §2.7): a user type goes to `.parachute/types/<name>.yaml` (every one, fields or not: the
  //     folder says it is a type), a plain tag with a description to `.parachute/tags/<name>.yaml`.
  //   - Formats 1 and 2: both go to `.parachute/schemas/<name>.yaml` as they always did; a type with no fields or
  //     parents says `kind: type`, or a format 1/2 reader would take it for a plain tag.
  //   - A built-in type's definition is the engine's and is never exported. Only the fields a person added to one
  //     are (`types.fields` of a built-in row holds only those), under the folder its format uses.
  const tagRecords = await store.listTagRecords();
  const recordedTypes = await store.recordedTypeNames();
  let schemasWritten = 0;
  const builtinUserFields = new Map<string, Record<string, unknown>>();
  for (const row of store.db.prepare("SELECT name, fields FROM types WHERE origin = 'builtin'").all() as Array<{ name: string; fields: string | null }>) {
    try {
      const parsed = JSON.parse(row.fields ?? "{}") as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && Object.keys(parsed).length > 0) {
        builtinUserFields.set(row.name, parsed as Record<string, unknown>);
      }
    } catch {
      // A corrupt fields column holds nothing a person can get back; doctor reports it.
    }
  }
  const writeDefinition = (dir: "schemas" | "types" | "tags", name: string, doc: Record<string, unknown>): void => {
    const relPath = join(SIDECAR_DIR, dir, sanitizeTagFilename(name) + ".yaml");
    const write = sink.writeText(relPath, emitYamlDoc(doc));
    if (!write.ok) {
      const what = dir === "schemas" ? "schema" : dir === "types" ? "type" : "tag";
      throw new Error(
        `export aborted: failed to write ${what} sidecar "${relPath}" for "${name}": ${write.reason}. ` +
        `Definitions are structural — a partial export would silently drop one — so this fails loudly.`,
      );
    }
    schemasWritten++;
  };
  const definitions: Array<{ name: string; dir: "schemas" | "types" | "tags"; doc: Record<string, unknown> }> = [];
  for (const tag of tagRecords) {
    if (isBuiltinType(tag.tag) || tag.origin === "builtin") {
      const added = builtinUserFields.get(tag.tag);
      if (added) definitions.push({ name: tag.tag, dir: format >= 3 ? "types" : "schemas", doc: { name: tag.tag, fields: added } });
      continue;
    }
    if (format < 3 && !writesSchemaSidecar(tag, recordedTypes)) continue;
    const doc: Record<string, unknown> = { name: tag.tag };
    if (tag.description !== undefined) doc.description = tag.description;
    if (tag.fields !== undefined) doc.fields = tag.fields;
    if (tag.relationships !== undefined) doc.relationships = tag.relationships;
    if (tag.parent_names !== undefined && tag.parent_names.length > 0) doc.parent_names = tag.parent_names;
    if (format >= 3) {
      if (tag.hidden === true) doc.hidden = true;
      if (tag.max_versions !== undefined) doc.max_versions = tag.max_versions;
    } else if (isBareType(tag, recordedTypes)) {
      doc.kind = "type";
    }
    definitions.push({ name: tag.tag, dir: format >= 3 ? "types" : "schemas", doc });
  }
  for (const plain of listPlainTags(store.db)) {
    if (!plain.description) continue;
    definitions.push({ name: plain.name, dir: format >= 3 ? "tags" : "schemas", doc: { name: plain.name, description: plain.description } });
  }
  // One name, one space, so names never collide; sorted so the write order (and any failure) is the same each run.
  definitions.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const { name, dir, doc } of definitions) writeDefinition(dir, name, doc);

  // 3. Per-note files — streamed in `EXPORT_BATCH_SIZE` batches (no
  // full-corpus load). If `since` is set, filter by updated_at >= since
  // (incremental export).
  const since = opts.since;
  const caseSensitive = sink.caseSensitive;
  let notesWritten = 0;
  let attachmentsWritten = 0;
  let sidecarsWritten = 0;
  const skipped: { path: string | undefined; reason: string }[] = [];
  const skippedAttachments: { note_id: string; attachment_id: string; path: string; reason: string }[] = [];
  const disambiguatedPaths: ExportStats["disambiguated_paths"] = [];

  // Case-collision detection (vault#327). On case-insensitive filesystems
  // (macOS APFS-default, Windows NTFS-default, FAT/exFAT), two notes whose
  // paths differ only by case collapse into one file on write — silent
  // data loss. The sink reports its namespace's case-sensitivity; on a
  // case-insensitive sink we build a lowercase `(path, extension)` index
  // during the walk and disambiguate colliding notes with an `__<id-short>`
  // filename suffix. The note's stored `path` (in frontmatter + sidecar)
  // stays canonical; only the on-disk filename is suffixed. Import recovers
  // the canonical path from frontmatter/sidecar, not from the filename.
  const seenLowerKeys = new Map<string, string>();

  // Strict-mode pre-scan (vault#327 Phase 2). When the caller passes
  // `failOnCaseCollision: true`, surface every collision group in one typed
  // error BEFORE any note write lands — partial-export-then-throw would
  // leave the operator a half-mirrored dir to clean up. The pre-scan walks
  // every note (NOT since-filtered: a collision can involve one old + one
  // new path). It streams in the same batches as the main pass and keeps
  // only lightweight `(id, path, extension)` entries — the pre-seam version
  // cached every full PortableNote to avoid a second `noteToPortable`, but
  // that reintroduced the whole-corpus memory hazard this refactor closes;
  // strict mode is a one-shot CLI flow, so the second serialize pass is an
  // acceptable trade for bounded memory.
  if (opts.failOnCaseCollision && !caseSensitive) {
    const groups = new Map<string, Array<{ note_id: string; path: string; extension: string }>>();
    for await (const note of iterateAllNotes(store)) {
      if (excludeNote?.(note)) continue;
      const portable = await noteToPortable(note, store, excludeNote);
      if (!portable.path || layout.has(portable.id)) continue; // UnpathedNames never folds two pathless notes into one name
      const ext = portable.extension ?? "md";
      const key = `${portable.path.toLowerCase()}|${ext.toLowerCase()}`;
      const entry = { note_id: portable.id, path: portable.path, extension: ext };
      const existing = groups.get(key);
      if (existing) {
        existing.push(entry);
      } else {
        groups.set(key, [entry]);
      }
    }
    const collisions = Array.from(groups.values()).filter((g) => g.length > 1);
    if (collisions.length > 0) {
      throw new CaseCollisionError(collisions);
    }
  }

  // Pathless markdown notes are named after their title (T-318 #16). The
  // reserved names are every pathed note under `_unpathed/` (not
  // since-filtered: an unchanged one still owns its file). Paged so a huge
  // `_unpathed/` folder never materializes at once (T-700 K-5).
  const reservedUnpathed: { relPath: string; id: string }[] = [];
  for await (const batch of walkNotesPaged(store, { pathPrefix: `${UNPATHED_DIR}/` }, undefined, EXPORT_BATCH_SIZE)) {
    for (const n of batch) {
      if (excludeNote?.(n)) continue;
      reservedUnpathed.push({ relPath: `${n.path}.${n.extension ?? "md"}`, id: n.id });
    }
  }
  const unpathedNames = new UnpathedNames(sink.listNoteFiles?.(UNPATHED_DIR) ?? [], reservedUnpathed);

  // One note's files. Called for each note the walk exports, then for a
  // note displaced by a pathed note's file (below).
  const exportedIds = new Set<string>();
  const exportNote = async (note: Note): Promise<void> => {
    if (excludeNote?.(note)) return;
    exportedIds.add(note.id);
    const portable = await noteToPortable(note, store, excludeNote);
    let relPath = layout.get(portable.id) ?? (!portable.path && supportsInlineFrontmatter(portable.extension ?? "md")
      ? unpathedNames.claim(portable)
      : portableExportFilePath(portable));

    // Decide whether this note's filename needs disambiguation (vault#327).
    // Only meaningful when the sink is case-insensitive AND a prior note's
    // (path, ext) tuple already claimed the same lowercased filename slot.
    // Pathless notes are immune: `UnpathedNames` compares names without
    // letter case on every sink.
    if (!caseSensitive && portable.path && !layout.has(portable.id)) {
      const ext = portable.extension ?? "md";
      const key = `${portable.path.toLowerCase()}|${ext.toLowerCase()}`;
      const prior = seenLowerKeys.get(key);
      if (prior !== undefined && prior !== portable.id) {
        // Collision: emit the disambiguated form. The frontmatter / sidecar
        // `path:` still holds the canonical (original) path so import
        // recovers the truth.
        const disambig = disambiguateFilename(portable.path, ext, portable.id);
        relPath = disambig;
        disambiguatedPaths.push({
          note_id: portable.id,
          original_path: portable.path,
          disambiguated_filename: disambig,
        });
      } else if (prior === undefined) {
        seenLowerKeys.set(key, portable.id);
      }
    }

    // Copy attachment binaries when the sink has them enabled. Each
    // attachment is path-traversal-guarded on both ends by the sink; missing
    // source files are skipped (warn) rather than aborting — the assets state
    // may legitimately lag the DB (e.g. file evicted while row persists).
    // Copied BEFORE the note text so the note's links can point at exactly
    // the binaries that landed (PortableAttachmentRef.body_link) with one
    // write per file — a key-collecting sink (cloud tar) must not see a note
    // twice. So a note whose text write is then refused still leaves its
    // binaries in the export (unreferenced, harmless).
    const writtenAttachmentIds = new Set<string>();
    if (sink.attachmentsEnabled && portable.attachments && portable.attachments.length > 0) {
      for (const att of portable.attachments) {
        // Dest: .parachute/attachments/<att-id>/<basename(att.path)>. Using
        // att.id as the directory name keeps multiple attachments with the
        // same basename from colliding; basename keeps it human-readable.
        const copyResult = sink.copyAttachment(att.path, attachmentSidecarPath(att));
        if (copyResult.ok) {
          attachmentsWritten++;
          writtenAttachmentIds.add(att.id);
        } else {
          skippedAttachments.push({
            note_id: portable.id,
            attachment_id: att.id,
            path: att.path,
            reason: copyResult.reason,
          });
        }
      }
    }

    // Only the exported bytes change: `portable` (and the store) keep the
    // note's real content.
    const exportedNote = writtenAttachmentIds.size > 0
      ? withRelativeAttachmentLinks(portable, relPath, writtenAttachmentIds)
      : portable;

    // vault#317 F3 — path-traversal guard now lives in the sink: a note with
    // `path: "../../.ssh/authorized_keys"` is refused (not written off-tree)
    // and surfaced in `skipped_notes` so the operator can fix the note.
    const noteWrite = sink.writeText(relPath, toPortableMarkdown(exportedNote, format));
    if (!noteWrite.ok) {
      skipped.push({ path: portable.path, reason: noteWrite.reason });
      return;
    }
    notesWritten++;
    // This note's file under `_unpathed/` from an earlier export into the same
    // folder (its old title, the id-named file older exports wrote, or the
    // time before it had a path) goes, so the folder keeps one file per note.
    unpathedNames.written(relPath, portable.id);
    for (const stale of unpathedNames.staleFiles(portable.id, relPath)) {
      const removed = sink.removeText?.(stale);
      if (removed && !removed.ok) {
        // eslint-disable-next-line no-console
        console.warn(`[export] could not remove "${stale}", an earlier file of note ${portable.id}: ${removed.reason}`);
      }
    }

    // Sidecar metadata write for non-frontmatter-compat extensions
    // (vault#328). The content file holds raw bytes (no YAML); the sidecar
    // at .parachute/notes-meta/<id>.yaml carries id/path/tags/metadata/
    // links/attachments/timestamps.
    const portableExt = portable.extension ?? "md";
    if (!supportsInlineFrontmatter(portableExt)) {
      const sidecarWrite = sink.writeText(
        join(SIDECAR_DIR, NOTES_META_DIR, `${portable.id}.yaml`),
        toSidecarYaml(portable, format),
      );
      if (!sidecarWrite.ok) {
        skipped.push({ path: portable.path, reason: sidecarWrite.reason });
      } else {
        sidecarsWritten++;
      }
    }
  };

  for await (const note of iterateAllNotes(store)) {
    if (excludeNote?.(note)) continue;
    if (since && !shouldIncludeForSince(note, since)) continue;
    await exportNote(note);
  }
  // A pathed note under `_unpathed/` took the file an earlier export gave
  // a pathless note. When the walk skipped that note (`--since`), write it
  // again so it gets a new name instead of vanishing from the folder.
  for (const id of unpathedNames.displaced) {
    if (exportedIds.has(id)) continue;
    const note = await store.getNote(id);
    if (note && !excludeNote?.(note)) await exportNote(note);
  }
  if (skipped.length > 0) {
    // Surface to the caller without aborting — partial export is more useful
    // than no export. CLI prints the list; programmatic callers inspect the
    // return value.
    for (const s of skipped) {
      // eslint-disable-next-line no-console
      console.warn(`[export] skipped note (path="${s.path ?? "<unpathed>"}"): ${s.reason}`);
    }
  }
  if (skippedAttachments.length > 0) {
    for (const s of skippedAttachments) {
      // eslint-disable-next-line no-console
      console.warn(`[export] skipped attachment (note=${s.note_id}, path="${s.path}"): ${s.reason}`);
    }
  }

  return {
    notes: notesWritten,
    schemas: schemasWritten,
    attachments: attachmentsWritten,
    sidecars: sidecarsWritten,
    case_insensitive_fs: !caseSensitive,
    disambiguated_paths: disambiguatedPaths,
    filtered_by_since: since !== undefined,
    skipped_traversal: skipped.length,
    skipped_notes: skipped,
    skipped_attachments: skippedAttachments,
  };
}

/**
 * Export a vault to a portable-markdown directory (the bun/fs backend —
 * thin wrapper over `exportVault` with an `FsExportSink`). Writes:
 *   - `<outDir>/.parachute/vault.yaml`
 *   - `<outDir>/.parachute/schemas/<tag>.yaml` for each tag that declares
 *     description/fields/relationships/parent_names.
 *   - `<outDir>/<note.path>.md` for each note (or `_unpathed/<title>.md`).
 *   - `<outDir>/.parachute/attachments/<id>/<basename>` for each attachment
 *     (only when `opts.assetsDir` is set; the sink's path-traversal guard
 *     rejects attachments whose source escapes assetsDir or whose dest would
 *     escape outDir).
 *
 * The frontmatter `attachments[].path` value preserves the original
 * vault-internal path (relative to `assetsDir`). Import restores the binary
 * to that path. The sidecar location is derived from `id` so it stays stable
 * across renames + different export runs.
 */
export async function exportVaultToDir(
  store: Store,
  opts: ExportOptions,
): Promise<ExportStats> {
  if (opts.format === 2 && existsSync(join(opts.outDir, SIDECAR_DIR, "vault.yaml"))) {
    // A record that gains a body, or changes type, moves to another file; the old one would stay and import first.
    throw new Error(
      `${opts.outDir} already holds an export. A format 2 export goes into an empty folder, so no file of an earlier ` +
      `one is left behind to be read as the note's current state.`,
    );
  }
  const sink = new FsExportSink({
    outDir: opts.outDir,
    assetsDir: opts.assetsDir,
    caseSensitiveOverride: opts.caseSensitiveOverride,
  });
  return exportVault(store, sink, {
    vaultName: opts.vaultName,
    vaultDescription: opts.vaultDescription,
    since: opts.since,
    exportedAt: opts.exportedAt,
    failOnCaseCollision: opts.failOnCaseCollision,
    format: opts.format,
  });
}

// ---------------------------------------------------------------------------
// Orphan sweep — for git-mirror's delete propagation
// ---------------------------------------------------------------------------

/**
 * Result of a `pruneOrphans` pass.
 */
export interface PruneOrphansStats {
  /** Note content files removed (frontmatter id not in `validNoteIds`). */
  notes_removed: number;
  /** Sidecar metadata files removed (under `.parachute/notes-meta/`). */
  sidecars_removed: number;
  /** Schema sidecars removed (under `.parachute/schemas/`). */
  schemas_removed: number;
  /** Attachment directories removed (under `.parachute/attachments/`). */
  attachment_dirs_removed: number;
  /**
   * Files we couldn't parse / classify. Surfaced for operator audit;
   * the sweep doesn't touch them. Empty when everything classified
   * cleanly.
   */
  unparseable_files: Array<{ path: string; reason: string }>;
}

/**
 * Options for the orphan-sweep pass. Run periodically (the mirror manager
 * arms a safety-net poll, default 1h) and after operator-visible deletions
 * (the mirror manager's targeted-deletion fast path also calls this for the
 * touched-set).
 *
 * The sweep is the bookkeeping cousin of the event-driven fast path: events
 * cover the common case (a single note deletion fires "deleted" → mirror
 * removes that file); the sweep covers anything the fast path missed
 * (direct SQL writes, app crashes between dispatch and handler, restart
 * gaps).
 */
export interface PruneOrphansOptions {
  /** Directory to sweep — same shape as an `exportVaultToDir` outDir. */
  outDir: string;
  /** Note IDs that should be kept (everything else under the export gets removed). */
  validNoteIds: Set<string>;
  /** Type (and, for a format 1/2 export, tag) names to keep: other definition sidecars under `.parachute/schemas/`
   *  and `.parachute/types/` get removed. */
  validTagNames: Set<string>;
  /** Plain tag names to keep under `.parachute/tags/` (format 3) and `.parachute/schemas/`. When absent, `tags/` is
   *  left alone. */
  validPlainTagNames?: Set<string>;
  /** Attachment IDs that should be kept (other dirs under `.parachute/attachments/` get removed). */
  validAttachmentIds: Set<string>;
  /**
   * Override `extension`-based content-file extension recognition. The
   * default treats `.md` and `.mdx` as having inline frontmatter (with
   * `id:` reachable via the file head); everything else needs a sidecar
   * lookup to know what id owns it.
   */
  supportsInlineFrontmatter?: (ext: string) => boolean;
}

/**
 * Sweep the export directory for files belonging to notes / tags /
 * attachments that no longer exist in the vault. Removes them so the
 * mirror's `git diff` reflects what vault actually has.
 *
 * Strategy:
 *   1. Walk content files. For each `.md` / `.mdx`, parse the frontmatter
 *      `id` and compare against `validNoteIds`. Mismatch → remove the
 *      file. Files we can't parse are recorded in `unparseable_files`
 *      and left alone (best-effort, no destructive guesses).
 *   2. For non-inline-frontmatter extensions (`.csv`, `.yaml`, etc.),
 *      check the matching `.parachute/notes-meta/<id>.yaml` sidecar — the
 *      sidecar carries the canonical `id` + `path` + `extension` triple.
 *      An orphaned sidecar (no matching content file) is also removed,
 *      and an orphaned content file (no matching sidecar) without a
 *      parseable frontmatter is left as unparseable.
 *   3. Walk `.parachute/schemas/` and `.parachute/types/` (and `.parachute/tags/`
 *      when `validPlainTagNames` is given). Each file is `<name>.yaml` (after
 *      filename sanitization). Parse the `name:` field; compare against
 *      the keep-set. Mismatch → remove.
 *   4. Walk `.parachute/attachments/`. Each subdir name IS the
 *      attachment id (per `exportVaultToDir`'s layout). Compare against
 *      `validAttachmentIds`. Mismatch → recursive remove.
 *
 * Returns counts so callers can log + decide whether to commit.
 *
 * Safe to call on a directory that's never been exported to (returns
 * zero counts; doesn't create anything).
 */
export function pruneOrphans(opts: PruneOrphansOptions): PruneOrphansStats {
  const stats: PruneOrphansStats = {
    notes_removed: 0,
    sidecars_removed: 0,
    schemas_removed: 0,
    attachment_dirs_removed: 0,
    unparseable_files: [],
  };

  const outDir = opts.outDir;
  if (!existsSync(outDir)) return stats;

  const supportsInline = opts.supportsInlineFrontmatter ?? supportsInlineFrontmatter;
  const sidecarRoot = join(outDir, SIDECAR_DIR);
  const notesMetaRoot = join(sidecarRoot, NOTES_META_DIR);
  const schemasRoot = join(sidecarRoot, "schemas");
  const attachmentsRoot = join(sidecarRoot, "attachments");

  // Path-traversal guard. `walkContentFiles` uses `statSync` which
  // follows symlinks — a symlink inside the mirror pointing OUTSIDE
  // `outDir` would resurface its target's files in the prune sweep,
  // and a bare `rmSync(filepath)` would delete them off-tree. Every
  // deletion in this function routes through `safeRm`, which calls
  // `realpathSync` (resolves through symlinks, unlike syntactic-only
  // `path.resolve`) and refuses to delete anything that isn't `outDir`
  // or beneath it after symlink resolution. Refusals get recorded in
  // `unparseable_files` so an operator can see what was skipped.
  // Reviewer-flagged on vault#382 (Critical #2).
  const outDirReal = realpathSync(outDir);
  const safeRm = (
    candidate: string,
    onSuccess: () => void,
    options: { recursive?: boolean } = {},
  ): void => {
    let real: string;
    try {
      real = realpathSync(candidate);
    } catch (err) {
      // realpathSync throws if the path doesn't exist or is unreadable.
      // Don't delete what we can't fully resolve.
      stats.unparseable_files.push({
        path: candidate,
        reason: `realpath failed: ${(err as Error).message ?? err}`,
      });
      return;
    }
    if (!isWithinDir(real, outDirReal)) {
      stats.unparseable_files.push({
        path: candidate,
        reason: "real path resolved outside mirror outDir — refusing to delete (symlink?)",
      });
      return;
    }
    try {
      // Delete via the resolved real path; never via the unresolved
      // candidate (which could route through a symlink we already
      // determined would escape).
      rmSync(real, { force: true, recursive: options.recursive ?? false });
      onSuccess();
    } catch (err) {
      stats.unparseable_files.push({
        path: candidate,
        reason: `unlink failed: ${(err as Error).message ?? err}`,
      });
    }
  };

  // ---- 1 + 2. Notes + sidecars ----
  //
  // First pass: build the sidecar id → { path, extension } map so we can
  // resolve non-inline-frontmatter content files via their sidecar.
  // Sidecars whose claimed (path, extension) doesn't map to an existing
  // content file are tracked as "orphaned sidecar" candidates.
  const sidecarById = new Map<string, { path: string | null; extension: string | null }>();
  const sidecarFilesById = new Map<string, string>(); // id → absolute filepath
  if (existsSync(notesMetaRoot)) {
    try {
      for (const entry of readdirSync(notesMetaRoot)) {
        if (!entry.endsWith(".yaml")) continue;
        const id = entry.slice(0, -5);
        const full = join(notesMetaRoot, entry);
        sidecarFilesById.set(id, full);
        try {
          const text = readFileSync(full, "utf-8");
          const own = ownKeysOf(parseFrontmatter(`---\n${text}---\n`).frontmatter);
          sidecarById.set(id, {
            path: typeof own.path === "string" ? (own.path as string) : null,
            extension: typeof own.extension === "string" ? (own.extension as string) : null,
          });
        } catch (err) {
          stats.unparseable_files.push({
            path: full,
            reason: `failed to parse sidecar: ${(err as Error).message ?? err}`,
          });
        }
      }
    } catch (err) {
      // Notes-meta dir read-error is non-fatal — record + carry on.
      stats.unparseable_files.push({
        path: notesMetaRoot,
        reason: `notes-meta walk failed: ${(err as Error).message ?? err}`,
      });
    }
  }

  // Now walk content files (everything outside the .parachute sidecar).
  const contentFiles = walkContentFiles(outDir);
  // Track which sidecars matched a content file so we can also remove
  // orphaned sidecars (sidecar present but content file gone).
  const pairedSidecarIds = new Set<string>();
  for (const filepath of contentFiles) {
    const ext = extname(filepath).slice(1).toLowerCase();
    if (supportsInline(ext)) {
      // Parse frontmatter, read id.
      try {
        const raw = readFileSync(filepath, "utf-8");
        const own = ownKeysOf(parseFrontmatter(raw).frontmatter);
        const id = typeof own.id === "string" ? (own.id as string) : null;
        if (!id) {
          stats.unparseable_files.push({
            path: filepath,
            reason: "no `id` in frontmatter",
          });
          continue;
        }
        if (!opts.validNoteIds.has(id)) {
          safeRm(filepath, () => {
            stats.notes_removed++;
          });
        }
      } catch (err) {
        stats.unparseable_files.push({
          path: filepath,
          reason: `read failed: ${(err as Error).message ?? err}`,
        });
      }
    } else {
      // Sidecar-required extension. Find the matching sidecar by
      // (path, extension) — sidecars are keyed by id, so we sweep the
      // sidecarById map.
      const relPath = relative(outDir, filepath).replace(/\\/g, "/");
      // Strip extension to get the canonical path stored in the sidecar
      // (vault paths don't carry extensions).
      const pathNoExt = relPath.slice(0, -(ext.length + 1));
      let foundId: string | null = null;
      for (const [id, info] of sidecarById.entries()) {
        if (
          info.path === pathNoExt &&
          (info.extension ?? "md").toLowerCase() === ext
        ) {
          foundId = id;
          break;
        }
      }
      if (!foundId) {
        // Content file with no sidecar — can't tell which note owns it.
        // Conservative: leave alone, record as unparseable.
        stats.unparseable_files.push({
          path: filepath,
          reason: "no sidecar metadata could be matched by (path, extension)",
        });
        continue;
      }
      pairedSidecarIds.add(foundId);
      if (!opts.validNoteIds.has(foundId)) {
        // Note is orphaned — remove both content and sidecar.
        safeRm(filepath, () => {
          stats.notes_removed++;
        });
        const sidecarPath = sidecarFilesById.get(foundId);
        if (sidecarPath) {
          safeRm(sidecarPath, () => {
            stats.sidecars_removed++;
          });
        }
      }
    }
  }

  // Sweep up orphaned sidecars (sidecar exists but no content file
  // matched OR sidecar's id isn't in validNoteIds).
  for (const [id, sidecarPath] of sidecarFilesById.entries()) {
    if (opts.validNoteIds.has(id) && pairedSidecarIds.has(id)) continue;
    if (opts.validNoteIds.has(id) && !pairedSidecarIds.has(id)) {
      // Sidecar refers to a valid note but the content file is gone —
      // that's an inconsistency, not an orphan. Leave the sidecar so
      // the next export can rewrite the content file alongside it.
      continue;
    }
    safeRm(sidecarPath, () => {
      stats.sidecars_removed++;
    });
  }

  // ---- 3. Definition sidecars ----
  // `schemas/` (formats 1 and 2) and `types/` (format 3) are kept by `validTagNames`; `tags/` (format 3) by
  // `validPlainTagNames`, and left alone when the caller passes none (no destructive guesses).
  const definitionDirs: Array<{ root: string; keep: ReadonlySet<string> }> = [
    {
      root: schemasRoot,
      keep: opts.validPlainTagNames ? new Set([...opts.validTagNames, ...opts.validPlainTagNames]) : opts.validTagNames,
    },
    { root: join(sidecarRoot, "types"), keep: opts.validTagNames },
    ...(opts.validPlainTagNames ? [{ root: join(sidecarRoot, "tags"), keep: opts.validPlainTagNames }] : []),
  ];
  for (const { root, keep } of definitionDirs) {
    if (!existsSync(root)) continue;
    try {
      for (const entry of readdirSync(root)) {
        if (!entry.endsWith(".yaml")) continue;
        const full = join(root, entry);
        try {
          const text = readFileSync(full, "utf-8");
          const { frontmatter } = parseFrontmatter(`---\n${text}---\n`);
          // No `name:`: fall back to the filename (sanitizeTagFilename turns `/` into `__`).
          const name = typeof frontmatter.name === "string" ? (frontmatter.name as string) : entry.slice(0, -5).replace(/__/g, "/");
          if (!keep.has(name)) {
            safeRm(full, () => {
              stats.schemas_removed++;
            });
          }
        } catch (err) {
          stats.unparseable_files.push({
            path: full,
            reason: `schema sweep failed: ${(err as Error).message ?? err}`,
          });
        }
      }
    } catch (err) {
      stats.unparseable_files.push({
        path: root,
        reason: `schemas walk failed: ${(err as Error).message ?? err}`,
      });
    }
  }

  // ---- 4. Attachment directories ----
  if (existsSync(attachmentsRoot)) {
    try {
      for (const entry of readdirSync(attachmentsRoot)) {
        const full = join(attachmentsRoot, entry);
        let stat;
        try {
          stat = statSync(full);
        } catch (err) {
          stats.unparseable_files.push({
            path: full,
            reason: `stat failed: ${(err as Error).message ?? err}`,
          });
          continue;
        }
        if (!stat.isDirectory()) continue;
        // The directory name IS the attachment id (per the export layout).
        if (!opts.validAttachmentIds.has(entry)) {
          safeRm(
            full,
            () => {
              stats.attachment_dirs_removed++;
            },
            { recursive: true },
          );
        }
      }
    } catch (err) {
      stats.unparseable_files.push({
        path: attachmentsRoot,
        reason: `attachments walk failed: ${(err as Error).message ?? err}`,
      });
    }
  }

  return stats;
}

/**
 * True iff the tag carries content the export writer will emit as a
 * schema sidecar (`.parachute/schemas/<tag>.yaml`). Bare-name tags
 * (the `tags` table has a row but description/fields/relationships/
 * parents are all empty) get no sidecar — and crucially, after
 * `deleteTagSchema` clears those fields the row persists with the
 * bare name. Callers building the `validTagNames` set for
 * `pruneOrphans` MUST filter through this predicate, otherwise the
 * stale sidecar lingers indefinitely.
 *
 * Reviewer-flagged on vault#382: without this filter, a cleared
 * schema's sidecar never gets pruned.
 */
export function hasSchemaContent(tag: TagRecord): boolean {
  if (tag.description !== undefined && tag.description.length > 0) return true;
  if (tag.fields && Object.keys(tag.fields).length > 0) return true;
  if (tag.relationships && Object.keys(tag.relationships).length > 0) return true;
  if (tag.parent_names && tag.parent_names.length > 0) return true;
  return false;
}

/**
 * A type (T-318 §8a) that only `tags.kind` records: recorded `type`
 * (`recordedTypes`, from `store.recordedTypeNames()`), with no fields and no
 * parents of its own. Import re-derives a type from the sidecar's fields and
 * parent_names; this one would come back as a plain tag, so its sidecar says
 * `kind: type`. Being another tag's parent doesn't count either way: it is read
 * live, never recorded, so a parent nobody promoted gets no `kind`, and a
 * promoted one keeps it when its last child goes, as in the live vault. Older
 * importers read only the keys they know and ignore it.
 */
export function isBareType(tag: TagRecord, recordedTypes: ReadonlySet<string>): boolean {
  if (!recordedTypes.has(tag.tag)) return false;
  if (tag.fields && Object.keys(tag.fields).length > 0) return false;
  return !(tag.parent_names && tag.parent_names.length > 0);
}

/**
 * True iff the export writer emits a schema sidecar for this tag: schema
 * content, or a type only `kind` records. The keep-list for `pruneOrphans`
 * must use this, or a mirror prunes the bare type's sidecar on every run.
 */
export function writesSchemaSidecar(tag: TagRecord, recordedTypes: ReadonlySet<string>): boolean {
  return hasSchemaContent(tag) || isBareType(tag, recordedTypes);
}

/**
 * Tag names may contain `/` (sub-tag hierarchy). Replace with `__` for the
 * filename so the sidecar stays flat: `.parachute/schemas/<safe>.yaml`.
 * Round-trip on import recovers the `/` form from the `name:` key inside
 * the file, not from the filename.
 */
function sanitizeTagFilename(tag: string): string {
  return tag.replace(/[/\\]/g, "__");
}

/**
 * Path-traversal guard (vault#317 F3). Returns true iff `candidate` is
 * exactly `root` or sits beneath it. Both inputs must be **already
 * resolved** (no `..` segments). Uses a trailing-separator check rather
 * than a bare `startsWith` so `outDir/foo` doesn't satisfy a containment
 * check for outDir `outDi` (substring-match false-positive).
 */
function isWithinDir(candidate: string, root: string): boolean {
  if (candidate === root) return true;
  return candidate.startsWith(root + pathSep);
}

/**
 * Probe whether `dir` lives on a case-sensitive filesystem (vault#327).
 *
 * The check writes a hidden tempfile, then tests whether the same file
 * is reachable via its uppercased name. macOS APFS-default and Windows
 * NTFS-default are case-insensitive (the file IS reachable); Linux
 * ext4 and macOS APFS-CS are case-sensitive (the file is NOT). Other
 * platforms (FAT32, exFAT, network shares to either) collapse to the
 * same probe result.
 *
 * Returns true when the filesystem distinguishes case, false otherwise.
 * Defaults to true (case-sensitive — current export behavior) if the
 * probe fails for any reason — we'd rather ship without disambiguation
 * than fail-closed on an unexpected I/O error mid-export.
 *
 * The probe cleans up after itself: tempfile is removed before return.
 * Tempfile name uses a UUID-ish suffix so concurrent probes don't
 * collide in shared directories.
 */
export function probeCaseSensitive(dir: string): boolean {
  const suffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  const lowerName = `._parachute_cs_probe_${suffix}`;
  const upperName = `._PARACHUTE_CS_PROBE_${suffix.toUpperCase()}`;
  const lowerPath = join(dir, lowerName);
  const upperPath = join(dir, upperName);
  try {
    writeFileSync(lowerPath, "");
    // On a case-insensitive FS, `existsSync(upperPath)` returns true
    // because upperPath references the same inode. On a case-sensitive
    // FS, the file at upperPath doesn't exist.
    const caseInsensitive = existsSync(upperPath);
    return !caseInsensitive;
  } catch {
    // Probe failed — assume case-sensitive (the conservative default
    // that matches today's export behavior).
    return true;
  } finally {
    try { rmSync(lowerPath, { force: true }); } catch {}
    // Defensive: if some FS variant created a distinct file at
    // upperPath, clean that too. No-op when it was the same inode.
    try { rmSync(upperPath, { force: true }); } catch {}
  }
}

/**
 * Compute the disambiguated filename for a colliding note (vault#327).
 * Appends `__<id-short>` to the path's basename, before the extension.
 * The id-short is the first 8 chars of the note ID — short enough to
 * stay readable, unique enough to avoid secondary collisions in
 * practice (vault IDs are timestamp-prefixed YYYY-MM-DD-HH-MM-SS-ffffff,
 * so the first 8 chars include the year + month + day).
 *
 * Example: `Journal/2025-05-26 Technology in Balance` (path) with
 * extension `md` + id `2025-05-26-09-15-42-123456` becomes
 * `Journal/2025-05-26 Technology in Balance__2025-05-.md`.
 *
 * The original path is preserved in the note's frontmatter/sidecar
 * `path:` field — import recovers the canonical path from there, not
 * from the disambiguated filename.
 *
 * **Assumption** (vault#331 N4): two notes created in the same month
 * share the first 8 chars of the id-prefix (`YYYY-MM-`). For import,
 * this is harmless because the resolver runs three tiers in order
 * (exact-case canonical path → leftover-bucket pick → id-prefix
 * scan), and sidecars are removed from the leftover map as they're
 * consumed. By the time the id-prefix scan runs for a disambiguated
 * filename, the only sidecars that could match are still-orphaned,
 * so there's at most one candidate per scan. If two notes in the
 * same month BOTH had disambiguated filenames AND the resolver had
 * to fall through to the prefix scan for both, the first match wins
 * deterministically (sorted dir walk). Bumping the slice to 12 or 14
 * chars would tighten this further but adds noise to filenames —
 * skip it until a real workload demands the change.
 */
function disambiguateFilename(path: string, extension: string, noteId: string): string {
  const idShort = noteId.slice(0, 8);
  return `${path}__${idShort}.${extension}`;
}

/**
 * Incremental-export inclusion test (vault#585). Compares millisecond
 * epochs via {@link timestampToMs} — the SAME UTC-correct parse the
 * `notes.updated_at_ms` column mirror was backfilled with (vault#586
 * `migrateToV26`) — instead of a TEXT `>=` comparison on the stored ISO
 * string. Import stores frontmatter timestamps VERBATIM, so an
 * aged/imported vault routinely carries non-canonical `updated_at`
 * (space-separated `2024-11-02 14:30:00`, a `+02:00` offset, no trailing
 * `Z`); those sort WRONG against a canonical `.toISOString()` bound under
 * plain string comparison, silently including or excluding notes from an
 * incremental export.
 *
 * The fallback chain mirrors `migrateToV26`'s exactly — `updatedAt` →
 * `createdAt` → the `0` (epoch) sentinel — so this function's answer for
 * any given note is identical to what filtering on the real
 * `updated_at_ms` column would produce; a note whose stored timestamp is
 * genuinely unparseable sorts as "ancient" and drops out of an
 * incremental export rather than being (wrongly) always-included or
 * always-excluded by an arbitrary string comparison.
 *
 * `since` is caller input (CLI `--since`), already validated upstream
 * (`Date.parse`-checked in `src/cli.ts` before this is ever reached from
 * the CLI) — `timestampToMs` is tried first for UTC-correctness on the
 * same non-canonical shapes, falling back to `Date.parse` for any exotic
 * shape `timestampToMs`'s stricter grammar doesn't cover. A genuinely
 * unparseable `since` (only reachable by calling the engine directly,
 * bypassing the CLI guard) yields `NaN`, against which `>=` is always
 * `false` — every note is excluded rather than the prior TEXT compare's
 * arbitrary (and possibly all-inclusive) result.
 */
function shouldIncludeForSince(note: Note, since: string): boolean {
  const stampMs = timestampToMs(note.updatedAt) ?? timestampToMs(note.createdAt) ?? 0;
  const sinceMs = timestampToMs(since) ?? Date.parse(since);
  return stampMs >= sinceMs;
}

// ---------------------------------------------------------------------------
// Vault-level import — read a portable-md directory back into a vault
// ---------------------------------------------------------------------------

export interface ImportOptions {
  /** Source directory (an `exportVaultToDir` output). */
  inDir: string;
  /**
   * Wipe the vault first (DELETE FROM notes; DELETE FROM tags;
   * cascade-deletes flow through note_tags/links/attachments). The
   * disaster-recovery path; the CLI gates this behind an
   * explicit confirm prompt. Default `false` — upsert-by-id semantics
   * (existing notes updated, new ones created).
   */
  blowAway?: boolean;
  /**
   * When set, attachment binaries are restored from
   * `<inDir>/.parachute/attachments/<id>/<basename>` to
   * `<assetsDir>/<frontmatter-path>`. When unset, the DB rows are
   * created but the binaries are left untouched (handy when assetsDir
   * isn't relevant or attachments weren't exported).
   */
  assetsDir?: string;
  /**
   * Dry run — parse the export, surface what would happen, but don't
   * write anything to the store or filesystem. The returned stats still
   * count "would-create" / "would-update" so the operator can audit.
   */
  dryRun?: boolean;
  /**
   * Shell records (`parachute/settings`, `parachute/applet-settings`, `parachute/pointer`, `parachute/receipt`) on a
   * merge into a vault that already has records (T-700 F5): each one is imported unless the vault has its own (the
   * same record, or a singleton or unique value it already holds), which is kept, and the import's copy reported in
   * `skipped_builtins`. `includeShell: true` imports every one over the vault's own, as a blow-away does. Into an
   * empty vault every shell record is imported. Held records (`parachute/held`) are always imported. Carried Allows
   * (`parachute/allowed`) are ALWAYS skipped on every import.
   */
  includeShell?: boolean;
  /**
   * With `blowAway`: the only vault id this import may take back from the export. A caller that has checked the id
   * against other vaults (`parachute restore`) names it, and an export that says another, or none, stops the import with
   * nothing written, rather than give two vaults one id. Only a new vault takes an id back, so a vault that isn't new
   * and empty stops the import too, before the wipe: nothing written there since it was made is lost.
   */
  expectVaultId?: string;
}

export interface ImportStats {
  notes_created: number;
  notes_updated: number;
  schemas_restored: number;
  links_restored: number;
  attachments_restored: number;
  /** Per-skipped-link detail: target note ID missing post-import.
   *  Common when a forward-ref points at a note that wasn't exported. */
  skipped_links: Array<{ source_id: string; target_id: string; relationship: string; reason: string }>;
  /** Per-skipped-attachment detail. */
  skipped_attachments: Array<{ note_id: string; attachment_id: string; reason: string }>;
  /**
   * Sidecars under `.parachute/notes-meta/` with no matching content
   * file on disk (vault#330 S2). Each entry records the sidecar's id +
   * the expected `(path, extension)` it claimed so the operator can
   * see what's orphaned. Empty when every sidecar paired with a
   * content file during the walk.
   */
  skipped_sidecars: Array<{ sidecar_id: string; expected_path: string | null; expected_extension: string | null; reason: string }>;
  /**
   * Tag schemas whose `parent_names` was DROPPED on restore because it
   * would have created a hierarchy cycle (vault#552 — the write-time cycle
   * guard in `upsertTagRecord`). The tag itself is still restored (its
   * description/fields/relationships land); only the offending
   * `parent_names` is skipped, so the import completes instead of aborting
   * mid-flight on an uncaught `ParentCycleError`. An OLD export that carried
   * a mutual-cycle fixture (accepted before the guard shipped) still
   * imports — the cycle is warned, not fatal. Empty in the common case.
   */
  skipped_schema_parents: Array<{ tag: string; parent_names: string[]; reason: string }>;
  /**
   * Fields restored WITHOUT their index because the vault reached
   * `INDEXED_FIELD_LIMIT` (0.9.2). The field, its declaration and every
   * value land; only `indexed` is turned off, so the import completes.
   * Empty unless the export came from a vault over the limit.
   */
  unindexed_schema_fields: Array<{ tag: string; field: string; reason: string }>;
  /**
   * Content files skipped because their frontmatter `id` couldn't be used as
   * a note key (vault#589 / FIX 3): a DUPLICATE id (a later file shares an id
   * with one already imported — the first wins, deterministically, since
   * `listContentFiles()` walks in sorted path order) or a BLANK id
   * (whitespace-only, e.g. `"   "`). Without this the later duplicate silently
   * clobbered the earlier note (data loss folded into "updated N") and a
   * blank id seeded a bogus map key. Each entry names the offending id, the
   * skipped file's path, and why. Empty in the common case.
   */
  skipped_duplicate_ids: Array<{ id: string; path: string | undefined; reason: string }>;
  /** Set when the caller passed `blowAway: true`; counts notes removed. */
  notes_wiped: number;
  /**
   * (tag, field) indexed-field declarations replayed after restoring tag
   * schemas — materializes the generated columns + indexes a live vault
   * would have. Without this an imported vault's schemas say `indexed: true`
   * but the backing columns don't exist until each tag is next `update-tag`'d
   * (queries fall back to full scans). See the import re-declare fix.
   */
  indexes_declared: number;
  /** Schema 34 (§2.7): imported built-in records that failed validation/pin/uniqueness and were kept whole as `parachute/held`. */
  held_records?: Array<{ id: string; path?: string; was: string[]; why: string }>;
  /**
   * Built-in records not imported, each with why (§2.7, T-700 F5): carried Allows always; on a merge into a vault that
   * has records, a shell record the vault already has its own of. `kind` is the built-in type.
   */
  skipped_builtins?: Array<{ id: string; path?: string; kind: string; types: string[]; reason: string }>;
}

// ---------------------------------------------------------------------------
// Import source — the read seam (Phase-1 shared-core, cloud design §4)
// ---------------------------------------------------------------------------

/**
 * Where an import reads its bytes from. `importVault` (the engine) owns all
 * replay policy (schema-before-notes ordering, sidecar resolution, upsert
 * merge, forward-ref link replay) and asks the source only to enumerate +
 * read — so a DO/R2 import (from an uploaded tarball / bucket) plugs its own
 * source in behind the same engine. `FsImportSource` is the bun backend
 * (reads an `exportVaultToDir` output directory).
 */
export interface ImportSource {
  /** `*.yaml` schema docs under `.parachute/schemas/` (name + raw text). */
  readSchemaFiles(): Array<{ name: string; text: string }>;
  /** Format 3: `*.yaml` type definitions under `.parachute/types/` (name + raw text). */
  readTypeFiles?(): Array<{ name: string; text: string }>;
  /** Format 3: `*.yaml` plain tag descriptions under `.parachute/tags/` (name + raw text). */
  readTagFiles?(): Array<{ name: string; text: string }>;
  /** Each `*.yaml` sidecar under `.parachute/notes-meta/` (file name + raw text); the name is for warnings. */
  readNotesMetaFiles(): Array<{ name: string; text: string }>;
  /** Content files as export-root-relative POSIX paths (sorted, dot-dirs
   *  excluded, containment-guarded). */
  listContentFiles(): string[];
  /** Read one content file by its export-relative path. */
  readContentFile(relPath: string): string;
  /** Whether attachment binaries are restored (fs: `assetsDir` wired). */
  readonly attachmentsEnabled: boolean;
  /** Restore one attachment binary. `srcRelPath` is export-root-relative
   *  (`.parachute/attachments/<att.id>/<basename>`); `destRelPath` is
   *  assets-relative (the note's `attachments[].path`). Only meaningful
   *  when `attachmentsEnabled`. */
  restoreAttachment(srcRelPath: string, destRelPath: string): SinkWriteResult;
}

/**
 * Filesystem `ImportSource` — reads an `exportVaultToDir` output directory.
 * Owns the read-side path-traversal guards so the engine consumes clean data.
 *
 * The export dir may be a git clone of someone else's repo (mirror import),
 * and a repo can carry symlinks. `path.resolve` doesn't follow links, so a
 * link pointing out of the clone (`note.md -> ~/.ssh/id_ed25519`, a folder
 * link, a sidecar or attachment link) passed the old check and pulled a
 * server file into a note body or the vault's assets (T-419, audit L3-02).
 * Every read now goes through {@link FsImportSource.fileIn}: the file's REAL
 * path (`realpathSync`, every link resolved) must be a regular file inside
 * the folder it belongs to (the export root for content,
 * `.parachute/attachments` for an attachment, the sidecar folder for a
 * sidecar), separator-aware, and that folder must be at its own place with no
 * link on the way to it. Per folder, not just "in the clone": the clone holds
 * `.git/config`, and that carries the clone URL with any stored token in it
 * (mirror import also deletes the clone's `.git` before importing). The
 * content walk also doesn't step into linked folders at all.
 */
export class FsImportSource implements ImportSource {
  readonly attachmentsEnabled: boolean;
  private readonly inDir: string;
  private readonly inDirReal: string;
  private readonly sidecar: string;
  private readonly assetsDirResolved?: string;

  constructor(opts: { inDir: string; assetsDir?: string }) {
    this.inDir = opts.inDir;
    // The root itself may sit under a link (macOS `/tmp` → `/private/tmp`).
    this.inDirReal = realpathSync(opts.inDir);
    this.sidecar = join(opts.inDir, SIDECAR_DIR);
    if (opts.assetsDir) this.assetsDirResolved = resolvePath(opts.assetsDir);
    this.attachmentsEnabled = !!opts.assetsDir;
  }

  /** The real path of `path` when it is a regular file inside `dir`, after
   *  resolving every symlink on the way; else `null`. `dir` (one of the
   *  export's own folders) must really be where it is named, not a link to
   *  some other folder of the clone (`.parachute/attachments -> ..` would let
   *  an attachment id name `.git`). */
  private fileIn(path: string, dir: string): string | null {
    let real: string;
    let dirReal: string;
    try {
      dirReal = realpathSync(dir);
      real = realpathSync(path);
      if (!statSync(real).isFile()) return null;
    } catch {
      return null;
    }
    if (dirReal !== join(this.inDirReal, relative(this.inDir, dir))) return null;
    return isWithinDir(real, dirReal) ? real : null;
  }

  private readSidecarYamls(dir: string): Array<{ name: string; text: string }> {
    if (!existsSync(dir)) return [];
    const out: Array<{ name: string; text: string }> = [];
    for (const entry of readdirSync(dir)) {
      if (!entry.endsWith(".yaml")) continue;
      const real = this.fileIn(join(dir, entry), dir);
      if (real === null) continue; // a link out of the export, or not a file
      out.push({ name: entry, text: readFileSync(real, "utf-8") });
    }
    return out;
  }

  readSchemaFiles(): Array<{ name: string; text: string }> {
    return this.readSidecarYamls(join(this.sidecar, "schemas"));
  }

  readTypeFiles(): Array<{ name: string; text: string }> {
    return this.readSidecarYamls(join(this.sidecar, "types"));
  }

  readTagFiles(): Array<{ name: string; text: string }> {
    return this.readSidecarYamls(join(this.sidecar, "tags"));
  }

  readNotesMetaFiles(): Array<{ name: string; text: string }> {
    return this.readSidecarYamls(join(this.sidecar, NOTES_META_DIR)).filter((f) => !f.name.startsWith("."));
  }

  listContentFiles(): string[] {
    const out: string[] = [];
    for (const filePath of walkContentFiles(this.inDir, { skipSymlinks: true })) {
      out.push(relative(this.inDir, filePath).split(pathSep).join("/"));
    }
    return out;
  }

  readContentFile(relPath: string): string {
    const real = this.fileIn(join(this.inDir, relPath), this.inDir);
    if (real === null) throw new Error(`"${relPath}" is not a file inside the export (a symlink out of it?)`);
    return readFileSync(real, "utf-8");
  }

  restoreAttachment(srcRelPath: string, destRelPath: string): SinkWriteResult {
    const attachmentsRootResolved = resolvePath(join(this.sidecar, "attachments"));
    const srcResolved = resolvePath(join(this.inDir, srcRelPath));
    if (!isWithinDir(srcResolved, attachmentsRootResolved)) {
      return { ok: false, reason: `path-traversal on source: "${srcResolved}" escapes attachments root` };
    }
    // One answer for missing and linked-away alike, so the warning can't tell
    // an importer whether some path exists on this server.
    const srcReal = this.fileIn(srcResolved, attachmentsRootResolved);
    if (srcReal === null) {
      return { ok: false, reason: `source attachment "${srcRelPath}" is missing, or not a file inside the export's attachments (a symlink out of them?)` };
    }
    // attachmentsEnabled guarantees assetsDirResolved is set.
    const assetsDirResolved = this.assetsDirResolved!;
    const destResolved = resolvePath(join(assetsDirResolved, destRelPath));
    if (!isWithinDir(destResolved, assetsDirResolved)) {
      return { ok: false, reason: `path-traversal on dest: "${destResolved}" escapes assetsDir` };
    }
    mkdirSync(dirname(destResolved), { recursive: true });
    copyFileSync(srcReal, destResolved);
    return { ok: true };
  }
}

/**
 * An export folder's `.parachute/vault.yaml`, read as the import reads every file of an export ({@link FsImportSource}):
 * only a regular file really inside the folder. Null when there is none; throws, having opened nothing, when it is a link
 * out of the export (or to nowhere), or a pipe or anything else that is no file. For what checks an export before
 * importing it.
 */
export function readExportManifest(inDir: string): string | null {
  const rel = `${SIDECAR_DIR}/vault.yaml`;
  const isLink = (p: string) => {
    try {
      return lstatSync(p).isSymbolicLink();
    } catch (e) {
      if (["ENOENT", "ENOTDIR"].includes((e as { code?: string }).code ?? "")) return false; // nothing there
      throw e;
    }
  };
  // existsSync follows links, so one that leads nowhere is asked after by itself: it isn't "no manifest".
  const side = join(inDir, SIDECAR_DIR);
  if (!existsSync(join(inDir, rel)) && !(isLink(side) && !existsSync(side)) && !isLink(join(inDir, rel))) return null;
  return new FsImportSource({ inDir }).readContentFile(rel);
}

/** Engine-level import options — the subset of `ImportOptions` that isn't
 *  fs-source-specific (`inDir`/`assetsDir` are owned by `FsImportSource`). */
export interface ImportEngineOptions {
  blowAway?: boolean;
  dryRun?: boolean;
  /** Import shell records over the vault's own on a merge (default false: a merge into a vault with records keeps the
   *  vault's own and reports the import's; T-700 F5). Always true on blowAway. */
  includeShell?: boolean;
  /** As {@link ImportOptions.expectVaultId}. */
  expectVaultId?: string;
  /**
   * Awaited while the import replays: after each wipe batch, every
   * {@link IMPORT_CHECKPOINT_NOTES} notes and attachments, every
   * {@link IMPORT_CHECKPOINT_LINKS} typed links, and every few hundred notes of
   * the final wikilink pass. A Durable Object runs the whole replay as one
   * implicit storage transaction unless the code yields to the event loop, and
   * the platform resets the object when one storage operation runs past ~30 s
   * (a 2,698-note vault needed ~33 s, T-318). Cloud passes a short timer here
   * so the writes commit in chunks. Self-host passes nothing: its import stays
   * one real transaction.
   *
   * The caller owns two consequences: other requests can run during each
   * await, so it must keep every other writer and reader out until the import
   * settles (cloud: the vault DO's import lock); and a failure part-way leaves
   * the chunks already committed (cloud: the vault stays import-pending and a
   * retry blow-away-replays it).
   */
  checkpoint?: () => Promise<void>;
}

export const IMPORT_CHECKPOINT_NOTES = 200;
export const IMPORT_CHECKPOINT_LINKS = 500;

/**
 * Sink-agnostic import engine (Phase-1 shared-core, cloud design §4). Reads
 * an `ImportSource` and replays it into `store`. `importPortableVault` wires
 * the fs backend; a DO/R2 backend supplies its own source.
 *
 * Restoration order (matters for forward refs):
 *   1. Tag schemas (so notes with schema-bearing tags validate cleanly).
 *   2. Notes — content/path/metadata/tags. Use `restoreNoteTimestamps`
 *      after create so created_at AND updated_at land at their exported
 *      values (regular createNote sets updated_at = created_at).
 *   3. Typed links — only now that all target notes exist (forward-ref
 *      pattern). Wikilinks rebuild themselves from `[[brackets]]` in
 *      content via the existing `syncAllWikilinks` pass.
 *   4. Attachments — DB row first, then file copy from sidecar to
 *      `<assetsDir>/<path>` when the source has attachments enabled.
 *
 * See vault#308 PR 2.
 */
export async function importVault(
  store: Store,
  source: ImportSource,
  opts: ImportEngineOptions = {},
): Promise<ImportStats> {
  const stats: ImportStats = {
    notes_created: 0,
    notes_updated: 0,
    schemas_restored: 0,
    links_restored: 0,
    attachments_restored: 0,
    skipped_links: [],
    skipped_attachments: [],
    skipped_sidecars: [],
    skipped_schema_parents: [],
    unindexed_schema_fields: [],
    skipped_duplicate_ids: [],
    notes_wiped: 0,
    indexes_declared: 0,
    held_records: [],
    skipped_builtins: [],
  };

  // Blow-away is all-or-nothing (vault#589 / FIX 1). A blow-away import wipes
  // the vault (step 1) then replays every schema/note/link/attachment. If any
  // replay step throws mid-flight — a `PathConflictError` from two source
  // files sharing a path, a malformed record, a crash — an UNWRAPPED run would
  // leave the vault wiped-and-partial with the originals gone for good. Wrap
  // the wipe + the whole replay in ONE transaction so a failure rolls back to
  // the exact pre-import vault. The transaction seam is re-entrant (SAVEPOINTs,
  // vault#589) so the replay's own transactional writes (`upsertTagRecord`,
  // `deleteTag` cascade, …) compose inside it rather than hitting SQLite's
  // "cannot start a transaction within a transaction". Additive (non-blow-away)
  // and dry-run imports are never destructive, so they replay unwrapped —
  // exactly as before. Hook dispatch stays best-effort/reconciled: no
  // registered hook does synchronous destructive work (the mirror arms a
  // debounce; transcription only fires on attachment `created` and kicks an
  // idempotent worker), so a rollback can't leave a half-applied side effect
  // the sweep won't reconcile.
  //
  // A caller that passes `checkpoint` asks for the opposite: writes committed in
  // chunks (cloud, where one transaction past ~30 s resets the Durable Object;
  // see ImportEngineOptions.checkpoint). Its import runs unwrapped, as it always
  // did in effect: before the DO backend gave transactionAsync a real
  // transaction (audit L2-05) this wrapper was a no-op there.
  // T-684: the wipe keeps the files of the attachments it deletes, since the import restores rows to the same
  // paths. Once it is done, the files it didn't restore go, as a delete's would.
  const wipedPaths = opts.blowAway && !opts.dryRun
    ? (store.db.prepare("SELECT DISTINCT path FROM attachments").all() as { path: string }[]).map((r) => r.path)
    : [];
  if (opts.blowAway && !opts.dryRun && !opts.checkpoint) {
    await transactionAsync(store.db, () => importVaultReplay(store, source, opts, stats));
  } else {
    await importVaultReplay(store, source, opts, stats);
  }
  // After the commit, should a caller ever run the import inside a transaction of its own.
  if (wipedPaths.length > 0) afterCommit(store.db, () => store.releaseUnreferencedAttachmentFiles?.(wipedPaths));

  return stats;
}

/**
 * The replay body of {@link importVault} — wipe (blow-away only) then restore
 * schemas → notes → links → attachments → wikilinks → indexes, mutating the
 * shared `stats`. Split out so `importVault` can run it either bare or inside a
 * single `transactionAsync` (the atomic blow-away path); the restoration order
 * and every skip/warn policy are unchanged from the pre-split code.
 */
async function importVaultReplay(
  store: Store,
  source: ImportSource,
  opts: ImportEngineOptions,
  stats: ImportStats,
): Promise<void> {
  // Read every YAML doc of this export as an export (see ScalarReading), so a
  // snapshot the old exporter wrote restores its metadata exactly.
  const reading = exportScalarReading(source);
  const format = exportFormatOf(source);
  // Notes of format 2 and format 3 exports use full YAML 1.2 scalar reading and verbatim bodies.
  const noteReading: ScalarReading = format >= 2 ? "export-2" : reading;
  const belowDoorStanding: BuiltinWriteStanding = {
    admin: true,
    scoped: false,
    member: false,
    shell: true,
    requireShellClaim: false,
    actor: null,
    via: "import",
  };
  // A restore into a fresh vault takes the export's id back (step 4b); a blow-away import over a vault in use keeps
  // its own, so another vault's scopes don't come along. Fresh: no records, live or deleted (no history), and no id
  // of its own (only an export of a vault that has had records makes one, so a vault whose id has gone out never takes another).
  const freshVault = !vaultHasBeenUsed(store.db) && storedVaultId(store.db) === null;
  // T-700 F5: a merge into a vault that has records keeps the vault's own shell records (settings and the like) where
  // the import carries one too; into a vault with none, nothing clashes and every one is imported.
  const keepOwnShell = !opts.blowAway && !opts.includeShell && store.db.prepare("SELECT 1 FROM notes LIMIT 1").get() != null;
  // Read once, before anything is written: what is checked here is what step 4b takes back.
  const exportedVaultId = exportVaultIdOf(source);
  if (opts.blowAway && opts.expectVaultId !== undefined && exportedVaultId !== opts.expectVaultId) {
    throw new Error("the export's vault id isn't the one expected (it may have changed while it was being read); run this again once nothing is writing the export");
  }
  if (opts.blowAway && opts.expectVaultId !== undefined && !vaultIsNew(store.db)) {
    throw new Error("the vault isn't new and empty, so it can't take the export's vault id back, and what it holds was left alone");
  }
  if (opts.blowAway && !opts.dryRun) {
    for (;;) {
      const batch = await store.queryNotes({ sort: "asc", limit: EXPORT_BATCH_SIZE, includeHidden: true });
      if (batch.length === 0) break;
      for (const note of batch) {
        await store.deleteNote(note.id, { captureHistory: false, keepAttachmentFiles: true, skillAuthority: "owner-below-door", standing: belowDoorStanding });
        stats.notes_wiped++;
      }
      if (opts.checkpoint) await opts.checkpoint();
    }
    // Clear type rows too: `deleteNote` clears memberships but leaves the definitions. `cascade: true` is REQUIRED
    // (vault#552): rows come back in name order, so a parent (`task`) is visited while its child (`task/work`) still
    // names it, and without `cascade` deleteTag returns `tag_referenced_as_parent` and leaves the parent behind.
    const tagRecords = await store.listTagRecords();
    for (const tag of tagRecords) {
      if (isBuiltinType(tag.tag) || tag.origin === "builtin") {
        // Built-in rows stay; clear any user-added fields on a clean slate.
        store.db.prepare("UPDATE types SET fields = '{}' WHERE name = ? AND origin = 'builtin'").run(tag.tag);
        continue;
      }
      await store.deleteTag(tag.tag, { cascade: true });
    }
    for (const plain of listPlainTags(store.db)) {
      await store.deletePlainTag(plain.name);
    }
    // Indexed fields whose declarer was already gone (the gitcoin defect) survive deleteTag; on a clean slate they'd
    // count against the indexed-field limit and cost the export's own fields their index.
    pruneOrphanedIndexedFields(store.db, { dryRun: false });
  }

  // 2. Type definitions (`.parachute/types/*.yaml` for Format 3, `.parachute/schemas/*.yaml` for Formats 1 & 2)
  //    and plain tag descriptions (`.parachute/tags/*.yaml` for Format 3).
  const schemaEntries = [
    ...(source.readTypeFiles?.() ?? []).map((f) => ({ ...f, fromTypesDir: true })),
    ...source.readSchemaFiles().map((f) => ({ ...f, fromTypesDir: false })),
  ].map((entry) => {
    const wrapped = `---\n${entry.text}${entry.text.endsWith("\n") ? "" : "\n"}---\n`;
    const { frontmatter } = parseFrontmatter(wrapped, reading, importKeyWarning(`${entry.fromTypesDir ? "type" : "schema"} ${entry.name}`));
    return { ...entry, frontmatter };
  });
  // T-700 F5: a format 1/2 export comes from before schema 34, where a skill was a record of the user type `skill`
  // (or of a type under it). The in-place upgrade (migrateToV34) makes those `parachute/skill`; an import of such an
  // export does the same, or a Cloud vault's skills would land on a box as plain records. Lower-cased, as there.
  const skillSubtypes = format <= 2 ? legacySkillSubtypes(schemaEntries.map((e) => e.frontmatter)) : new Set<string>();
  for (const { fromTypesDir, frontmatter: rawFrontmatter } of schemaEntries) {
    let frontmatter = rawFrontmatter;
    // a built-in renamed since the export (T-734) takes its added fields to the new name
    const tagName = typeof frontmatter.name === "string" ? renamedBuiltin(frontmatter.name) : null;
    if (!tagName) continue;
    // Legacy format 1/2 platform names (`parachute-*`) are already registered as `parachute/*` built-ins.
    if (!fromTypesDir && isLegacyParachuteName(tagName)) continue;
    if (format <= 2 && !fromTypesDir) {
      // The legacy `skill` type is `parachute/skill` now; a type under it keeps its own name and loses `skill` as a
      // parent (built-ins have no subtypes), as migrateToV34 does.
      if (tagName.toLowerCase() === "skill") continue;
      if (skillSubtypes.has(tagName.toLowerCase()) && Array.isArray(frontmatter.parent_names)) {
        // It named a parent, so it was a type; it stays one without `skill`.
        frontmatter = { ...frontmatter, kind: "type", parent_names: (frontmatter.parent_names as unknown[]).filter((p) => typeof p !== "string" || p.toLowerCase() !== "skill") };
      }
    }
    if (opts.dryRun) {
      stats.schemas_restored++;
      continue;
    }
    if (isBuiltinType(tagName)) {
      // Built-ins only import user-added fields; their own definition is owned by the engine (§2.7).
      const addedFields = frontmatter.fields && typeof frontmatter.fields === "object" && !Array.isArray(frontmatter.fields)
        ? (frontmatter.fields as Record<string, any>)
        : null;
      if (addedFields && Object.keys(addedFields).length > 0) {
        try {
          await store.upsertTagRecord(tagName, { fields: addedFields });
          stats.schemas_restored++;
        } catch (err) {
          if (!(err instanceof BuiltinTypeLockedError)) throw err;
        }
      }
      continue;
    }
    const parentNames = (frontmatter.parent_names as string[] | null | undefined) ?? null;
    const maxVersions = frontmatter.max_versions;
    const badCap = maxVersionsProblem(tagName, maxVersions) !== null;
    if (badCap) console.warn("[import] a max_versions that a type cannot take (not a whole number from 1 to 10000, or on _default): imported without it");
    const patch = {
      description: (frontmatter.description as string | null | undefined) ?? null,
      fields: (frontmatter.fields as Record<string, unknown> | null | undefined) as any ?? null,
      relationships: (frontmatter.relationships as Record<string, unknown> | null | undefined) as any ?? null,
      parent_names: parentNames,
      // Everything under `.parachute/types/` is a type, fields or not (format 3). A format 1/2 schema file says so
      // with `kind: type`, or by declaring fields or parents.
      ...(fromTypesDir || frontmatter.kind === "type" ? { kind: "type" as const } : {}),
      ...(frontmatter.hidden === true ? { hidden: true } : {}),
      ...(typeof maxVersions === "number" && !badCap ? { max_versions: maxVersions } : {}),
    };
    // Retries until the schema lands. Each retry drops one thing, so it ends.
    let attempt: typeof patch = patch;
    for (;;) {
      try {
        await store.upsertTagRecord(tagName, attempt);
        break;
      } catch (err) {
        if (err instanceof BuiltinTypeLockedError) break;
        // vault#552: the write-time cycle guard rejects a `parent_names` that would close a hierarchy cycle. An old
        // export carrying one (accepted before the guard shipped) must still import: drop the offending
        // `parent_names` and warn, never abort mid-flight (on a blow-away the vault is already wiped, so a throw here
        // would leave it empty). The record named parents, so it was a type: it stays one without them.
        if (err instanceof ParentCycleError && attempt.parent_names !== null) {
          stats.skipped_schema_parents.push({
            tag: tagName,
            parent_names: parentNames ?? [],
            reason: `parent_names would create a hierarchy cycle (${err.cycle.join(" → ")}); dropped on import`,
          });
          attempt = { ...attempt, parent_names: null, kind: "type" as const };
          continue;
        }
        // 0.9.2 ceiling: an export from a vault over INDEXED_FIELD_LIMIT still imports whole. The field and its values
        // land; only its index is left off. The refusal names every new field the write asked for and how many the
        // vault holds, so one retry keeps what fits and turns off the rest.
        if (err instanceof IndexedFieldLimitError && attempt.fields) {
          const room = Math.max(0, err.limit - err.got);
          const over = err.fields.slice(room);
          const fields = { ...(attempt.fields as Record<string, any>) };
          let changed = false;
          for (const field of over) {
            if (fields[field]?.indexed !== true) continue;
            fields[field] = { ...fields[field], indexed: false };
            stats.unindexed_schema_fields.push({ tag: tagName, field, reason: `the vault reached the limit of ${err.limit} indexed fields` });
            changed = true;
          }
          if (changed) {
            attempt = { ...attempt, fields };
            continue;
          }
        }
        throw err;
      }
    }
    stats.schemas_restored++;
  }

  // A parent is a type. A format 1/2 export can name a parent whose own schema file only describes it (a plain tag
  // on import) or that has no file at all; make each one a type, so the hierarchy reads as it did.
  if (!opts.dryRun) {
    const records = await store.listTagRecords();
    const typeNames = new Set(records.map((t) => t.tag));
    for (const record of records) {
      for (const parent of record.parent_names ?? []) {
        if (typeNames.has(parent) || isBuiltinType(parent)) continue;
        await store.upsertTagRecord(parent, { kind: "type" });
        typeNames.add(parent);
      }
    }
  }

  for (const { name, text } of source.readTagFiles?.() ?? []) {
    const wrapped = `---\n${text}${text.endsWith("\n") ? "" : "\n"}---\n`;
    const { frontmatter } = parseFrontmatter(wrapped, reading, importKeyWarning(`tag ${name}`));
    const tagName = typeof frontmatter.name === "string" ? frontmatter.name : null;
    if (!tagName || isBuiltinType(tagName)) continue;
    if (opts.dryRun) continue;
    try {
      upsertPlainTag(store.db, tagName, {
        description: (frontmatter.description as string | null | undefined) ?? null,
      });
    } catch {
      // If a user type already owns this name, skip plain tag upsert.
    }
  }

  // 3. Notes. Walk every content file (dot-dirs already excluded by the
  // source). For frontmatter-compatible extensions (md, mdx) parse inline
  // metadata. For sidecar-required extensions (csv, yaml, json, etc.) look
  // up metadata in `.parachute/notes-meta/<id>.yaml`.
  //
  // The sidecar's `path` + `extension` are the source of truth for the
  // user-visible filename — but we walk filenames first and INDEX sidecars
  // by `(path, extension)` for O(1) lookup per content file. Sidecars with
  // no matching content file are warned about (and skipped) rather than
  // triggering a write — preserves the export-bytes-are-truth invariant.
  // Sidecar index keyed by lowercased `<path>|<ext>` so the walker's
  // filename-derived key (also lowered) matches. The bucket holds the full
  // sidecar(s) — multiple entries occur when two notes share a
  // case-insensitive path (vault#327 collisions). The lookup picks the right
  // sidecar from the bucket using the walker's case-preserved filename + the
  // disambiguated-id-suffix heuristic.
  const sidecarByKey = new Map<string, Record<string, unknown>[]>();
  const sidecarByIdLeftover = new Map<string, Record<string, unknown>>();
  for (const { name, text } of source.readNotesMetaFiles()) {
    // The sidecar is a bare YAML doc (no `---`); wrap to reuse the shared
    // frontmatter parser.
    const wrapped = `---\n${text}${text.endsWith("\n") ? "" : "\n"}---\n`;
    const parsedSidecar = parseFrontmatter(wrapped, noteReading, importKeyWarning(`${NOTES_META_DIR}/${name}`), { verbatimBody: format >= 2 });
    const frontmatter = format >= 3
      ? decodeFrontmatterV3(parsedSidecar.frontmatter)
      : format === 2
        ? decodeFrontmatterV2(parsedSidecar.frontmatter)
        : parsedSidecar.frontmatter;
    const sidecarId = typeof frontmatter.id === "string" ? frontmatter.id : null;
    const sidecarPath = typeof frontmatter.path === "string" ? frontmatter.path : null;
    const sidecarExt = typeof frontmatter.extension === "string" ? frontmatter.extension : null;
    if (!sidecarId) continue;
    // Index by (path, ext) tuple lowered so case-insensitive walks match.
    // Multi-value bucket lets two case-collided sidecars coexist until the
    // per-file lookup picks the right one.
    if (sidecarPath && sidecarExt) {
      const key = `${sidecarPath.toLowerCase()}|${sidecarExt.toLowerCase()}`;
      const bucket = sidecarByKey.get(key);
      if (bucket) bucket.push(frontmatter);
      else sidecarByKey.set(key, [frontmatter]);
    }
    sidecarByIdLeftover.set(sidecarId, frontmatter);
  }

  // Track per-import (id → portable) so we can replay typed links after all
  // notes exist.
  const seenNotes = new Map<string, PortableNote>();
  // T-700 F5: the normalized path and extension of each record this import has taken in, so a shell record at a path
  // another record of the export took is found before the write (a dry run lists it too). Exact case, as the store's
  // unique index: an export of a vault that holds case-twins brings both back. (Against the vault's own records the
  // shell check folds case, so a shell record never adds a case-twin of a path the vault had.)
  const importPaths = new Map<string, string>();
  const importPathKey = (p: string | undefined, ext: string): string | null => {
    const norm = normalizePath(p);
    return norm ? `${norm}\u0000${ext}` : null;
  };
  const fileOfId = new Map<string, string>();
  let sinceCheckpoint = 0;
  for (const relPath of source.listContentFiles()) {
    if (opts.checkpoint && ++sinceCheckpoint >= IMPORT_CHECKPOINT_NOTES) {
      sinceCheckpoint = 0;
      await opts.checkpoint();
    }
    // Derive the file's extension (lowercased, no leading dot) and the
    // user-visible note path (everything between the export root and the
    // extension). The source returns POSIX-relative paths already.
    const extWithDot = extname(relPath); // e.g. ".csv"
    const fileExt = extWithDot.slice(1).toLowerCase();
    if (fileExt.length === 0) continue;
    const userPath = relPath.slice(0, relPath.length - extWithDot.length);

    let frontmatter: Record<string, unknown>;
    let content: string;
    if (supportsInlineFrontmatter(fileExt)) {
      const raw = source.readContentFile(relPath);
      // Formats 2 and 3 keep the body's bytes as written (CRLF included); format 1 has always read it line by line.
      const parsed = parseFrontmatter(raw, noteReading, importKeyWarning(`"${relPath}"`), { verbatimBody: format >= 2 });
      frontmatter = format >= 3
        ? decodeFrontmatterV3(parsed.frontmatter)
        : format === 2
          ? decodeFrontmatterV2(parsed.frontmatter)
          : parsed.frontmatter;
      content = parsed.content;
    } else {
      // Resolve which sidecar this content file belongs to. Two sources of
      // ambiguity to handle:
      //   1. vault#327 case-collisions on a case-insensitive FS — multiple
      //      sidecars share the same lowered (path, ext) key.
      //   2. Disambiguated filenames — `<base>__<id-prefix>.<ext>` — where
      //      the walker's path doesn't match any sidecar's canonical path.
      // Resolution order: exact-case match within the bucket → id-prefix
      // match against the disambiguation suffix → first remaining sidecar in
      // the bucket → fall through to id-prefix scan of all leftovers.
      let found: Record<string, unknown> | undefined;
      const key = `${userPath.toLowerCase()}|${fileExt}`;
      const bucket = sidecarByKey.get(key);
      if (bucket && bucket.length > 0) {
        // Try exact-case match on canonical path first — distinguishes
        // case-collided notes when the FS preserves filename case but not
        // equality.
        found = bucket.find((s) => typeof s.path === "string" && s.path === userPath);
        if (!found) {
          // No exact-case match. Pick a sidecar from the bucket whose id is
          // still in `leftover` (i.e. not yet consumed by a prior file in
          // the walk). This keeps two case-collided notes on a case-sensitive
          // replay from claiming the same sidecar twice.
          found = bucket.find((s) => typeof s.id === "string" && sidecarByIdLeftover.has(s.id));
        }
      }
      if (!found) {
        // Disambiguated filename fallback: `<base>__<id-prefix>.<ext>`. Strip
        // the suffix, then find a leftover sidecar whose id starts with that
        // prefix.
        const disambigMatch = userPath.match(/^(.*)__([A-Za-z0-9-]{6,})$/);
        if (disambigMatch) {
          const idPrefix = disambigMatch[2]!;
          for (const [sidecarId, sidecar] of sidecarByIdLeftover) {
            if (sidecarId.startsWith(idPrefix)) {
              found = sidecar;
              break;
            }
          }
        }
      }
      if (!found) {
        // No sidecar — log and skip. Importing the raw bytes with no metadata
        // would orphan the row (no id, no path, no timestamps). Better to
        // surface the gap than silently lose shape.
        // eslint-disable-next-line no-console
        console.warn(`[import] skipped "${relPath}": no matching sidecar at ${NOTES_META_DIR}/<id>.yaml (path="${userPath}", extension="${fileExt}")`);
        continue;
      }
      frontmatter = found;
      content = source.readContentFile(relPath);
      // Mark this sidecar as consumed so subsequent files (and the
      // stale-sidecar pass) don't double-count.
      const sidecarId = typeof found.id === "string" ? found.id : null;
      if (sidecarId) sidecarByIdLeftover.delete(sidecarId);
    }

    const id = typeof frontmatter.id === "string" ? frontmatter.id : null;
    if (!id) {
      // No `id` → legacy obsidian-style note. Skip with a warning; the
      // importer is for the portable-md format, the legacy path stays on the
      // obsidian.ts parseObsidianVault flow.
      // eslint-disable-next-line no-console
      console.warn(`[import] skipped "${relPath}": no \`id\` in frontmatter (legacy obsidian format — use parseObsidianVault)`);
      continue;
    }
    const created_at = typeof frontmatter.created_at === "string" ? frontmatter.created_at : new Date().toISOString();
    const updated_at = typeof frontmatter.updated_at === "string" ? frontmatter.updated_at : created_at;
    const path = typeof frontmatter.path === "string" ? frontmatter.path : undefined;
    // Trust the frontmatter/sidecar extension first; fall back to the
    // filename extension. Notes without an explicit extension default to "md"
    // (back-compat with pre-vault#328 exports).
    const extension = typeof frontmatter.extension === "string"
      ? frontmatter.extension
      : fileExt || "md";
    const rawTypes = Array.isArray(frontmatter.types)
      ? frontmatter.types.filter((t): t is string => typeof t === "string")
      : undefined;
    const rawTags = Array.isArray(frontmatter.tags)
      ? frontmatter.tags.filter((t): t is string => typeof t === "string")
      : undefined;
    const rawMetadata = (frontmatter.metadata && typeof frontmatter.metadata === "object" && !Array.isArray(frontmatter.metadata))
      ? frontmatter.metadata as Record<string, unknown>
      : undefined;
    // Schema 34 (§8.2): Format 1 and 2 imports reshape platform records into Schema 34 shape, as migrateToV34 does
    // in place: legacy skills become `parachute/skill` and path-only applet settings `parachute/applet-settings`
    // (T-700 F5).
    let importedTypes: string[] = rawTypes ? [...rawTypes] : [];
    let importedTags: string[] = rawTags ? [...rawTags] : [];
    let importedMeta: Record<string, unknown> | undefined = rawMetadata ? { ...rawMetadata } : undefined;
    if (format === 1 || format === 2) {
      const reshaped = reshape({
        path: path ?? null,
        extension,
        types: importedTypes,
        tags: importedTags,
        fields: importedMeta ?? {},
      }, { migrateSkills: true, skillSubtypes, migrateAppletSettingsByPath: true });
      importedTypes = reshaped.types;
      importedTags = reshaped.tags;
      importedMeta = Object.keys(reshaped.fields).length > 0 ? reshaped.fields : rawMetadata ? {} : undefined;
    }
    // T-734: an export from before a built-in's rename names the old type (`parachute/bundle` is `parachute/setup`).
    importedTypes = [...new Set(importedTypes.map(renamedBuiltin))];

    // Schema 34 (§2.7): Built-in import policy table:
    // - Carried Allows (`parachute/allowed`): ALWAYS skipped (no write stamp in export).
    // - Held records (`parachute/held`): always imported; they are a person's own data set aside.
    // - Other shell records (`settings`, `applet-settings`, `pointer`, `receipt`; T-700 F5): imported, except on a
    //   merge into a vault with records, which keeps its own where it has one (`keepOwnShell`, below) and reports the
    //   import's copy. Before, a merge dropped every one, even into an empty vault, without a word.
    // - Builder, open, admin, signed trust (`approval`, `keys`): kept.
    const builtinDefs = builtinsIn([...importedTypes, ...importedTags]);
    if (builtinDefs.some((d) => d.type === "parachute/allowed")) {
      stats.skipped_builtins?.push({
        id,
        path,
        kind: "parachute/allowed",
        types: importedTypes,
        reason: "carried Allows (parachute/allowed) are skipped on import because exports carry no hub write stamp",
      });
      continue;
    }
    const shellDef = builtinDefs.find((d) => d.cls === "shell" && d.type !== "parachute/held");

    // Schema 34 (§2.7): Validate imported built-in records (and trust paths); any non-conforming or hand-edited
    // built-in lands whole as `parachute/held` (never dropped, never aborts).
    const holdRecord = (why: string) => {
      const was = [...new Set([...importedTypes, ...importedTags])];
      const wasStr = nonHeldBuiltins[0]?.type ?? was[0] ?? "unknown";
      importedMeta = heldFields(importedMeta ?? {}, wasStr, why);
      importedTypes = ["parachute/held"];
      importedTags = [];
      stats.held_records?.push({ id, path, was, why });
    };
    const pinnedPathType = pinnedTrustTypeForPath(path);
    const nonHeldBuiltins = builtinDefs.filter((d) => d.type !== "parachute/held");
    if (nonHeldBuiltins.length > 1) {
      holdRecord(`record carried multiple built-in types: ${nonHeldBuiltins.map((d) => d.type).join(", ")}`);
    } else if (nonHeldBuiltins.length === 1) {
      const def = nonHeldBuiltins[0]!;
      const fieldsObj = importedMeta ?? {};
      if (def.pinned && !pathMatchesPinned(def.pinned, path)) {
        holdRecord(`${def.type} must be at its pinned path (got ${path ?? "(no path)"})`);
      } else if (def.cls === "trust" && (importedTypes.some((t) => t !== def.type) || importedTags.length > 0)) {
        holdRecord(`trust record ${def.type} cannot carry extra types or tags`);
      } else if (def.cls === "trust" && Object.keys(fieldsObj).some((k) => !(k in def.fields))) {
        const extra = Object.keys(fieldsObj).filter((k) => !(k in def.fields));
        holdRecord(`trust record ${def.type} carried undeclared field(s): ${extra.join(", ")}`);
      } else {
        const v = validateBuiltinRecord(def, fieldsObj);
        if (v.violations.length > 0) {
          holdRecord(v.violations.map((e) => e.message).join("; "));
        }
      }
    } else if (pinnedPathType && !importedTypes.includes("parachute/held")) {
      holdRecord(`record at pinned trust path "${path}" does not carry ${pinnedPathType}`);
    }

    const types = importedTypes.length > 0 ? importedTypes : undefined;
    const tags = importedTags.length > 0 ? importedTags : undefined;
    const metadata = importedMeta;
    const links = Array.isArray(frontmatter.links) ? frontmatter.links : undefined;
    // Format 4 (T-655 D10): the record's own links are a map; Format 1–3 lists (by target id) are read as ever.
    const directLinks = format >= 4 && !Array.isArray(frontmatter.links)
      ? directLinksFromMap(frontmatter.links, (rel, why) => console.warn(`[import] "${relPath}": a link under "${rel}" was left out: ${why}`))
      : [];
    const linkScopes = format >= 4 ? linkScopesFrom(frontmatter.link_scopes) : [];
    let attachments = Array.isArray(frontmatter.attachments) ? frontmatter.attachments : undefined;
    // Undo the export's attachment-link rewrite, exactly where it recorded one.
    if (attachments) ({ content, attachments } = fromExportedAttachmentLinks(content, attachments, extension));

    const portable: PortableNote = {
      id,
      content,
      created_at,
      updated_at,
      extension,
      ...(path ? { path } : {}),
      ...(types && types.length > 0 ? { types } : {}),
      ...(tags && tags.length > 0 ? { tags } : {}),
      ...(metadata ? { metadata } : {}),
      ...(links ? { links: links as PortableLink[] } : {}),
      ...(directLinks.length > 0 ? { direct_links: directLinks } : {}),
      ...(linkScopes.length > 0 ? { link_scopes: linkScopes } : {}),
      ...(attachments ? { attachments: attachments as PortableAttachmentRef[] } : {}),
    };

    // FIX 3 (vault#589) — guard the `seenNotes` key before it's set:
    //   - A whitespace-only id ("   ") slips past the `!id` truthiness guard
    //     above (non-empty string) but is not a real note key. Skip it rather
    //     than seeding a bogus map entry / clobbering a real note.
    //   - A DUPLICATE id means a LATER content file carries an id already
    //     imported from an earlier file. The old `Map.set` silently
    //     last-wins-clobbered the first note (data loss, folded into
    //     "updated N"). Keep the FIRST (deterministic — `listContentFiles()`
    //     returns sorted paths) and skip the later, recording the collision.
    // Both cases land in `skipped_duplicate_ids` + a per-file `console.warn`
    // so the operator sees the collision instead of it vanishing.
    if (id.trim() === "") {
      stats.skipped_duplicate_ids.push({
        id,
        path: portable.path,
        reason: "blank (whitespace-only) id is not a valid note key",
      });
      // eslint-disable-next-line no-console
      console.warn(`[import] skipped "${relPath}": blank (whitespace-only) \`id\` in frontmatter`);
      continue;
    }
    if (format === 2 && fileOfId.has(id)) {
      // Two files of one format 2 export for one note: a stale copy from an earlier export into the same folder.
      // Taking either would restore a note that is out of date, so the import stops (a blow-away rolls back).
      throw new Error(
        `two files of this export hold the note ${id}: "${fileOfId.get(id)}" and "${relPath}". ` +
        `One is left over from an earlier export into the same folder. Remove the stale one, or export again into an empty folder.`,
      );
    }
    fileOfId.set(id, relPath);
    if (seenNotes.has(id)) {
      const kept = seenNotes.get(id)!;
      stats.skipped_duplicate_ids.push({
        id,
        path: portable.path,
        reason: `duplicate id "${id}" — already imported from an earlier file${kept.path ? ` (path="${kept.path}")` : ""}; kept the first, skipped this one`,
      });
      // eslint-disable-next-line no-console
      console.warn(`[import] skipped "${relPath}": duplicate id "${id}" (kept the first file's note; this file's content is NOT imported)`);
      continue;
    }
    // T-700 F5: a shell record at a path another record of this export took is left out and reported, in every mode;
    // and a merge into a vault with records keeps the vault's own shell records. Each is left out here, before
    // `seenNotes` (so no later pass adds its links or files to anything) and before the dry-run count (so a dry run
    // lists it too). A clash with a record this import wrote is not the vault's own: it is written as before (a
    // built-in clash held; a path clash caught below, in a real run only).
    const heldRec = [...(types ?? []), ...(tags ?? [])].includes("parachute/held");
    if (shellDef && nonHeldBuiltins.length === 1 && !heldRec) {
      const twinKey = importPathKey(path, extension);
      const twin = twinKey ? importPaths.get(twinKey) : undefined;
      if (twin) {
        stats.skipped_builtins?.push({
          id,
          path,
          kind: shellDef.type,
          types: importedTypes,
          reason: `another record of this export (${twin}) is at the same path; left out`,
        });
        continue;
      }
      const own = keepOwnShell ? vaultOwnShellClash(store.db, shellDef, { id, path, extension, metadata }, seenNotes) : null;
      if (own) {
        stats.skipped_builtins?.push({
          id,
          path,
          kind: shellDef.type,
          types: importedTypes,
          reason: `${own}; a merge keeps the vault's own (import with include-shell, or blow-away, to replace it)`,
        });
        continue;
      }
    }
    // A held copy of a shell record the vault holds live under the same id: a merge keeps the live one (an update by id would
    // turn it back into the held copy) and reports the held one.
    if (keepOwnShell && heldRec && store.db.prepare(
      `SELECT 1 FROM record_types WHERE note_id = ? AND type_name IN (${SHELL_TYPES.map(() => "?").join(", ")})`,
    ).get(id, ...SHELL_TYPES)) {
      // The import may have just set this record aside as held (a bad field, say): it was never written, so drop that.
      const heldAt = stats.held_records?.findIndex((h) => h.id === id) ?? -1;
      const heldWhy = heldAt >= 0 ? stats.held_records!.splice(heldAt, 1)[0]!.why : null;
      stats.skipped_builtins?.push({
        id,
        path,
        kind: "parachute/held",
        types: importedTypes,
        reason: `${heldWhy ? `held on import (${heldWhy}), and ` : ""}this vault holds this record live under the same id; a merge keeps it (import with include-shell, or blow-away, to replace it)`,
      });
      continue;
    }
    seenNotes.set(id, portable);
    const pathKey = importPathKey(path, extension);
    if (pathKey && !importPaths.has(pathKey)) importPaths.set(pathKey, id);

    if (opts.dryRun) {
      const existing = await store.getNote(id);
      if (existing) stats.notes_updated++; else stats.notes_created++;
      continue;
    }

    // Upsert by id. createNote will throw on duplicate id; check first.
    // After a blow-away wipe no note can exist yet (the wipe took them all and
    // seenNotes drops repeated ids), so skip the lookup (T-318: it is one of the
    // per-note costs that kept a 2,700-note import over cloud's limits).
    const existing = opts.blowAway ? null : await store.getNote(id);
    const writeNoteToStore = async (
      finalTypes: string[] | undefined,
      finalTags: string[] | undefined,
      finalMeta: Record<string, unknown> | undefined,
      atPath: string | undefined = path,
    ) => {
      if (existing) {
        await store.updateNote(id, {
          content,
          ...(atPath !== undefined ? { path: atPath } : {}),
          ...(finalMeta ? { metadata: finalMeta } : {}),
          extension,
          skillAuthority: "owner-below-door",
          standing: belowDoorStanding,
        });
        // Upsert merge policy (vault#319 F2): content always replaced; path and metadata replaced when the file
        // declares them, else kept; types and tags replaced wholesale by the imported sets. For a strict
        // replace-by-id, use blow-away.
        if (existing.tags && existing.tags.length > 0) {
          await store.untagNote(id, existing.tags, { skillAuthority: "owner-below-door", standing: belowDoorStanding });
        }
        // tagNote files a name that is a type under the record's types, any other under its tags; so first make
        // sure each of the file's types is one in this vault.
        for (const t of finalTypes ?? []) {
          if (!isBuiltinType(t) && !(await store.getTagRecord(t))) await store.upsertTagRecord(t, { kind: "type" });
        }
        const names = [...new Set([...(finalTypes ?? []), ...(finalTags ?? [])])];
        if (names.length > 0) {
          await store.tagNote(id, names, { skillAuthority: "owner-below-door", standing: belowDoorStanding });
        }
        stats.notes_updated++;
      } else {
        await store.createNote(content, {
          id,
          ...(atPath ? { path: atPath } : {}),
          ...(finalTypes && finalTypes.length > 0 ? { types: finalTypes } : {}),
          ...(finalTags && finalTags.length > 0 ? { tags: finalTags } : {}),
          ...(finalMeta ? { metadata: finalMeta } : {}),
          created_at,
          extension,
          deferWikilinkSync: true,
          skillAuthority: "owner-below-door",
          standing: belowDoorStanding,
        });
        stats.notes_created++;
      }
    };
    // A merge import into a vault where a name the file calls a type is still a plain tag: the export is the truth
    // for what the name is, so promote it (its other records move with it) rather than refuse the record.
    if (!opts.blowAway) {
      for (const t of types ?? []) {
        if (!isBuiltinType(t) && getPlainTag(store.db, t)) await store.upsertTagRecord(t, { kind: "type" });
      }
    }
    // A held record is never left out for its path (T-700 F5): when it is taken, it lands at `<path> (held <its id>)` (with
    // its id in it, so no other record of the export is at it), or with no path if even that is taken, and its
    // held_records entry says where. A dry run writes nothing, so it can't show the move.
    const writeHeld = async (finalTypes: string[] | undefined, finalTags: string[] | undefined, finalMeta: Record<string, unknown> | undefined): Promise<void> => {
      try {
        await writeNoteToStore(finalTypes, finalTags, finalMeta);
        return;
      } catch (err: any) {
        const base = normalizePath(path);
        if (!(err && err.code === "PATH_CONFLICT" && base)) throw err;
        // The record itself keeps where it was (in its `why`), so a repair can put it back once the stats are gone.
        const priorWhy = typeof finalMeta?.why === "string" ? finalMeta.why : "";
        const movedMeta = { ...(finalMeta ?? {}), why: `${priorWhy}${priorWhy ? "; " : ""}its path "${base}" was taken on import` };
        let at: string | undefined = `${base} (held ${id})`;
        try {
          await writeNoteToStore(finalTypes, finalTags, movedMeta, at);
        } catch (again: any) {
          if (!(again && again.code === "PATH_CONFLICT")) throw again;
          at = undefined;
          await writeNoteToStore(finalTypes, finalTags, movedMeta, "");
        }
        if (pathKey && importPaths.get(pathKey) === id) importPaths.delete(pathKey);
        const atKey = importPathKey(at, extension);
        if (atKey && !importPaths.has(atKey)) importPaths.set(atKey, id);
        const why = at ? `its path "${base}" was taken, so it was imported at "${at}"` : `its path "${base}" was taken, so it was imported with no path`;
        const entry = stats.held_records?.find((h) => h.id === id);
        if (entry) {
          entry.path = at;
          entry.why = `${entry.why}; ${why}`;
        } else {
          stats.held_records?.push({ id, path: at, was: ["parachute/held"], why });
        }
      }
    };
    // A record replacing the vault's held copy of it takes none of the held copy's fields (`was`, `why`, the bad
    // value), even when its file declares no metadata.
    const repairsHeld = !heldRec && !!existing && [...(existing.types ?? []), ...(existing.tags ?? [])].includes("parachute/held");
    try {
      if (heldRec) await writeHeld(types, tags, metadata);
      else await writeNoteToStore(types, tags, metadata ?? (repairsHeld ? {} : undefined));
    } catch (err: any) {
      // A shell record whose path is taken after all (one the checks above couldn't see) is left out and reported,
      // never aborting the import (T-700 F5). Before, a merge left out every shell record without a word. Other records
      // abort on a taken path, as they always have.
      if (err && err.code === "PATH_CONFLICT" && shellDef && nonHeldBuiltins.length === 1) {
        seenNotes.delete(id);
        if (pathKey && importPaths.get(pathKey) === id) importPaths.delete(pathKey);
        stats.skipped_builtins?.push({
          id,
          path,
          kind: shellDef.type,
          types: importedTypes,
          reason: `${err.message || String(err)}; left out`,
        });
        continue;
      }
      // Singleton / unique / pinned conflict on an imported built-in -> hold whole as `parachute/held` (§2.7).
      if (err && err.name === "BuiltinRecordError" && nonHeldBuiltins.length > 0) {
        const why = err.message || String(err);
        const was = [...new Set([...(types ?? []), ...(tags ?? [])])];
        const heldMeta = heldFields(metadata ?? {}, nonHeldBuiltins[0]!.type, why);
        stats.held_records?.push({ id, path, was, why });
        await writeHeld(["parachute/held"], [], heldMeta);
      } else {
        throw err;
      }
    }
    await store.restoreNoteTimestamps(id, created_at, updated_at, { skillAuthority: "owner-below-door" });
  }

  // 3b. Drain remaining sidecars (vault#330 S2). Any entry still in
  // `sidecarByIdLeftover` after the content-file walk is orphaned — its
  // expected content file wasn't on disk. Record the gap in
  // `skipped_sidecars` so programmatic callers can surface or repair.
  for (const [sidecarId, sidecar] of sidecarByIdLeftover) {
    const expectedPath = typeof sidecar.path === "string" ? sidecar.path : null;
    const expectedExt = typeof sidecar.extension === "string" ? sidecar.extension : null;
    stats.skipped_sidecars.push({
      sidecar_id: sidecarId,
      expected_path: expectedPath,
      expected_extension: expectedExt,
      reason: expectedPath
        ? `no content file at "${expectedPath}.${expectedExt ?? "md"}"`
        : "sidecar has no `path:` field; orphaned by construction",
    });
    // eslint-disable-next-line no-console
    console.warn(`[import] orphaned sidecar "${sidecarId}.yaml": ${stats.skipped_sidecars[stats.skipped_sidecars.length - 1]!.reason}`);
  }

  // 4. Typed links — replay only now that all notes exist. Wikilinks (which
  // the exporter excludes from `links:`) rebuild from content brackets via
  // syncAllWikilinks (a callable Store method).
  let linksSinceCheckpoint = 0;
  for (const [sourceId, portable] of seenNotes) {
    if (!portable.links) continue;
    for (const link of portable.links) {
      if (opts.checkpoint && ++linksSinceCheckpoint >= IMPORT_CHECKPOINT_LINKS) {
        linksSinceCheckpoint = 0;
        await opts.checkpoint();
      }
      // Confirm target exists. Forward refs to notes the export didn't
      // include (subset export) are skipped with a warning rather than
      // aborting.
      const target = await store.getNote(link.target);
      if (!target) {
        stats.skipped_links.push({
          source_id: sourceId,
          target_id: link.target,
          relationship: link.relationship,
          reason: `target note ${link.target} not present in vault after import`,
        });
        continue;
      }
      if (opts.dryRun) {
        stats.links_restored++;
        continue;
      }
      await store.createLink(sourceId, link.target, link.relationship, link.metadata, { skillAuthority: "owner-below-door" });
      stats.links_restored++;
    }
  }

  // 4b. Format 4 (T-655 D10): a record's own links, by their words — a record's path resolves to it, a waiting link
  // waits again — so none is skipped. Its `scope` (the narrow view it was written in) is kept only on an import into
  // the vault the export came from (D3): another vault's keys aren't this one's.
  // A blow-away import into a fresh vault is a restore: the vault takes back the id it was exported with, so its links
  // keep their scope and a re-export reads the same.
  const adopt = !!(opts.blowAway && exportedVaultId && freshVault);
  if (adopt && !opts.dryRun) {
    vaultId(store.db);
    store.db.prepare("UPDATE vault_meta SET value = ? WHERE key = 'vault_id'").run(exportedVaultId);
  }
  // An import reads the id without making one: a vault with no id yet isn't the one the export came from.
  const sameVault = exportedVaultId !== null && (adopt || exportedVaultId === storedVaultId(store.db));
  for (const [sourceId, portable] of seenNotes) {
    if (!portable.direct_links) continue;
    for (const link of portable.direct_links) {
      if (opts.checkpoint && ++linksSinceCheckpoint >= IMPORT_CHECKPOINT_LINKS) {
        linksSinceCheckpoint = 0;
        await opts.checkpoint();
      }
      if (opts.dryRun) {
        stats.links_restored++;
        continue;
      }
      // A narrow key's link is written again as that key: resolved in its view, so a link that waited for a record
      // the key can't see waits again rather than binding to it (D1).
      const scoped = link.scope && sameVault && !link.href ? { linkVisible: scopeView(store.db, link.scope), linkScope: link.scope } : {};
      await store.addLink(sourceId, link.href
        ? { href: link.href, relationship: link.relationship, metadata: link.metadata ?? null, ...(link.label ? { label: link.label } : {}) }
        : { target: link.file ?? "", relationship: link.relationship, metadata: link.metadata ?? null }, { skillAuthority: "owner-below-door", ...scoped });
      stats.links_restored++;
    }
  }

  // 5. Attachments — DB row then file copy (when the source has attachments
  // enabled). Skip the file-copy phase when it isn't; the DB row still
  // restores so callers operating without an assetsDir keep parity.
  let attachmentsSinceCheckpoint = 0;
  for (const [noteId, portable] of seenNotes) {
    if (!portable.attachments) continue;
    for (const att of portable.attachments) {
      if (opts.checkpoint && ++attachmentsSinceCheckpoint >= IMPORT_CHECKPOINT_NOTES) {
        attachmentsSinceCheckpoint = 0;
        await opts.checkpoint();
      }
      if (opts.dryRun) {
        stats.attachments_restored++;
        continue;
      }
      // DB row first so the path column matches the export. The public
      // addAttachment re-mints the attachment id (there's no id-preserving
      // Store method today), so a round-trip changes att.id values while
      // (note_id, path) stays stable — a known PR-2-scope limitation
      // documented in CHANGELOG.
      const attachment = await store.addAttachment(
        noteId,
        att.path,
        att.mime_type,
        att.metadata,
        { skillAuthority: "owner-below-door" },
      );

      // File copy: from sidecar to assetsDir. Source uses the EXPORTED
      // att.id (what the exporter wrote), not our freshly-minted row id.
      if (source.attachmentsEnabled) {
        const result = source.restoreAttachment(attachmentSidecarPath(att), att.path);
        if (!result.ok) {
          stats.skipped_attachments.push({
            note_id: noteId,
            attachment_id: attachment.id,
            reason: result.reason,
          });
          continue;
        }
      }
      stats.attachments_restored++;
    }
  }

  // 6. Sync wikilinks across the imported set so `[[brackets]]` in content
  // rebuild link rows for the imported notes.
  if (!opts.dryRun) {
    await store.syncAllWikilinks(opts.checkpoint ? { checkpoint: opts.checkpoint } : undefined);
  }

  // 6b. Format 4: a narrow key's body and field links, rebuilt above as the importer's, go back to that key's view
  // (D1, D3: into the vault the export came from only), so one that waited for a record the key can't see waits again.
  if (!opts.dryRun && sameVault) {
    for (const [sourceId, portable] of seenNotes) {
      if (portable.link_scopes) restoreLinkScopes(store.db, sourceId, portable.content, portable.link_scopes);
    }
  }

  // 7. Re-declare indexed fields (belt-and-suspenders + authoritative count).
  // Step 2 restored tag schemas via `store.upsertTagRecord`, which already
  // materializes the backing generated columns + indexes as it persists each
  // schema. This explicit reconcile is therefore idempotent on the happy
  // path; it stays as a safety net and gives the authoritative
  // `indexes_declared` count.
  if (!opts.dryRun) {
    stats.indexes_declared = await store.reconcileDeclaredIndexes();
  } else {
    // Dry-run: count what WOULD be declared without touching the DB. Counts
    // every `indexed: true` field including unsupported types, whereas the
    // applied `reconcileDeclaredIndexes` skips un-indexable types — so the
    // dry-run can over-count. It's a "how much indexing work" signal, not a
    // row-exact promise.
    for (const { text } of [...(source.readTypeFiles?.() ?? []), ...source.readSchemaFiles()]) {
      const wrapped = `---\n${text}${text.endsWith("\n") ? "" : "\n"}---\n`;
      const { frontmatter } = parseFrontmatter(wrapped, reading);
      const fields = frontmatter.fields;
      if (fields && typeof fields === "object" && !Array.isArray(fields)) {
        for (const spec of Object.values(fields as Record<string, { indexed?: boolean }>)) {
          if (spec?.indexed === true) stats.indexes_declared++;
        }
      }
    }
  }
}

/**
 * Read a portable-md export directory back into a vault (the bun/fs backend
 * — thin wrapper over `importVault` with an `FsImportSource`). Lossless
 * counterpart to `exportVaultToDir`. With `blowAway: true`, replaces vault
 * state byte-equivalent to the export (the disaster-recovery path). Without
 * it, upserts by frontmatter `id` — existing notes updated in place, new
 * notes created. See `importVault` for the restoration order.
 */
export async function importPortableVault(
  store: Store,
  opts: ImportOptions,
): Promise<ImportStats> {
  const sidecar = join(opts.inDir, SIDECAR_DIR);
  if (!existsSync(join(sidecar, "vault.yaml"))) {
    throw new Error(
      `not a portable-md export: missing ${join(SIDECAR_DIR, "vault.yaml")} in "${opts.inDir}". ` +
      `If this is a legacy Obsidian-shape directory, use the obsidian.ts \`parseObsidianVault\` ` +
      `path instead — vault#308 importer only handles the portable-md format.`,
    );
  }
  const source = new FsImportSource({ inDir: opts.inDir, assetsDir: opts.assetsDir });
  return importVault(store, source, { blowAway: opts.blowAway, dryRun: opts.dryRun, includeShell: opts.includeShell, expectVaultId: opts.expectVaultId });
}

// ---------------------------------------------------------------------------
// Parser — shared with `obsidian.ts` (legacy back-compat) via re-export
// ---------------------------------------------------------------------------

/**
 * Parse YAML frontmatter from markdown content. Returns
 * { frontmatter, content } where content has frontmatter stripped.
 *
 * Hand-rolled parser — no YAML library dep. Handles the subset of YAML
 * the emitter produces plus the legacy obsidian shapes the importer has
 * to accept: bare strings, single-quoted strings, booleans, integers,
 * floats, inline arrays `[a, b]`, block arrays, block objects, and the
 * `key: { inline }` form.
 *
 * This is the canonical parser for the portable-md format. The legacy
 * `parseFrontmatter` in `obsidian.ts` delegates here.
 */
export function parseFrontmatter(
  raw: string,
  reading: ScalarReading = "yaml",
  warn?: (message: string) => void,
  opts: { verbatimBody?: boolean } = {},
): {
  frontmatter: Record<string, unknown>;
  content: string;
} {
  // 1. Strip a leading UTF-8 BOM (U+FEFF) if present. Without this an
  //    Obsidian export saved with a BOM (`﻿---\n…`) fails the open
  //    test and the whole file — frontmatter included — falls into the
  //    body, silently losing id/tags/timestamps (contract FX-FENCE-BOM).
  const src = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;

  // 2. Line-scan close-fence (CRLF-aware). The opening line must be
  //    EXACTLY `---`; the closing fence is the FIRST subsequent line that
  //    is EXACTLY `---` — not `----`, not `---text`, not `  ---`. An
  //    unclosed block means the whole file is body (never swallow). This
  //    replaces the old `indexOf("\n---")` which wrongly matched `\n----`
  //    and `\n---more` (contract §1.1, FX-FENCE-FOURDASH-OPEN).
  const lines = src.split(/\r?\n/);
  if (lines[0] !== "---") return { frontmatter: {}, content: src };

  let closeIdx = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i] === "---") { closeIdx = i; break; }
  }
  if (closeIdx === -1) return { frontmatter: {}, content: src };

  const yamlBlock = lines.slice(1, closeIdx).join("\n");
  let content = lines.slice(closeIdx + 1).join("\n");
  if (opts.verbatimBody) {
    // The text after the closing fence's own line break, as it is: a CRLF body stays CRLF.
    let at = 0;
    for (let i = 0; i <= closeIdx; i++) {
      const nl = src.indexOf("\n", at);
      at = nl === -1 ? src.length : nl + 1;
    }
    content = src.slice(at);
  }
  return { frontmatter: parseBlock(yamlBlock, 0, reading, warn).value, content };
}

/** The import's warning for a frontmatter line whose key could not be read: names the file and the key (#75). */
function importKeyWarning(file: string): (message: string) => void {
  // eslint-disable-next-line no-console
  return (message) => console.warn(`[import] ${file}: ${message}`);
}

/**
 * How a scalar is read. `"yaml"` is plain YAML, for frontmatter anyone may
 * have written (Obsidian, the legacy shim). The importer reads a portable-md
 * export with `"export"`: neither this exporter nor the old one ever writes a
 * non-empty flow collection, so an unquoted `[..]` or `{..}` there is a string
 * the old exporter left unquoted (`[[Projects/Alpha]]`, `[draft]`, `{x}`).
 * `"old-export"` is for an export dated before {@link FLOW_QUOTING_SINCE}: it
 * also undoes the old exporter's other loss, a string that itself started and
 * ended with a quote (`'single'`, `"double"`), which plain YAML unquotes. The
 * old exporter single-quoted only what its `needsQuote` asked for and
 * double-quoted only strings with control characters, so a quoted scalar it
 * could not have produced is the literal value.
 */
export type ScalarReading = "yaml" | "export" | "old-export" | "export-2";

/**
 * The exporter quotes strings that start with `[ ] { } , ' "` since 2ca5178
 * (authored at this instant). Every export dated earlier came from the exporter
 * that did not, which is every snapshot taken before 2026-10-29.
 */
export const FLOW_QUOTING_SINCE = "2026-10-29T20:14:06Z";

/** The {@link ScalarReading} for an export, from its `.parachute/vault.yaml`. */
function exportScalarReading(source: ImportSource): ScalarReading {
  let text: string;
  try {
    text = source.readContentFile(`${SIDECAR_DIR}/vault.yaml`);
  } catch {
    return "export";
  }
  const at = parseFrontmatter(`---\n${text}${text.endsWith("\n") ? "" : "\n"}---\n`).frontmatter.exported_at;
  const ms = typeof at === "string" ? Date.parse(at) : NaN;
  return Number.isFinite(ms) && ms < Date.parse(FLOW_QUOTING_SINCE) ? "old-export" : "export";
}

/**
 * The `export_format_version` of an export, from its `.parachute/vault.yaml`: 1 when it names none (the oldest
 * exports didn't). A format this program doesn't read is refused up front, with the ones it does, rather than read
 * as if it were format 1.
 */
/** The exporting vault's id, from a Format 4 export's `.parachute/vault.yaml` (null before Format 4). */
function exportVaultIdOf(source: ImportSource): string | null {
  try {
    return readExportVaultId(source.readContentFile(`${SIDECAR_DIR}/vault.yaml`));
  } catch {
    return null;
  }
}

/** The shell built-in types (settings, applet settings, pointers, receipts), held aside. */
const SHELL_TYPES = Object.values(BUILTIN_TYPES).filter((d) => d.cls === "shell" && d.type !== "parachute/held").map((d) => d.type);

/**
 * Why a shell record from an import clashes with a record the vault had before the import, or null when it doesn't
 * (T-700 F5): the vault holds the same record, the record's path, the type's one record (a singleton), or a unique
 * value of it. Records this import wrote (`seen`) don't count: they are not the vault's own.
 */
function vaultOwnShellClash(
  db: Database,
  def: BuiltinDef,
  rec: { id: string; path: string | undefined; extension: string; metadata: Record<string, unknown> | undefined },
  seen: ReadonlyMap<string, unknown>,
): string | null {
  // A held copy the vault has of this record is not its own: the export's record replaces it, by id, as a repair.
  const heldCopy = !!db.prepare("SELECT 1 FROM record_types WHERE note_id = ? AND type_name = 'parachute/held'").get(rec.id);
  const own = (rows: { id: string; path: string | null }[]) => rows.find((r) => !seen.has(r.id) && !(heldCopy && r.id === rec.id));
  if (!heldCopy && db.prepare("SELECT 1 FROM notes WHERE id = ?").get(rec.id)) return `this vault already has this ${def.type} record`;
  // The normalized path, as the store stores it, in any (ASCII) case: path lookups (getNoteByPath, wikilinks, if_exists)
  // fold case, so a shell record at a case-twin of the vault's path is the vault's own too. Shell records only; other
  // records merge by path as they always have.
  const path = normalizePath(rec.path);
  if (path) {
    const holder = own(db.prepare("SELECT id, path FROM notes WHERE path = ? COLLATE NOCASE AND extension = ?").all(path, rec.extension) as { id: string; path: string | null }[]);
    if (holder) return `the vault's record ${holder.id} already holds the path "${holder.path}"`;
  }
  const ofType = (extra = "", ...args: SQLQueryBindings[]) =>
    db.prepare(`SELECT n.id, n.path FROM record_types rt JOIN notes n ON n.id = rt.note_id WHERE rt.type_name = ?${extra}`).all(def.type, ...args) as { id: string; path: string | null }[];
  if (def.singleton) {
    const one = own(ofType());
    if (one) return `this vault has its own ${def.type} ("${one.path ?? one.id}"), and a vault holds one`;
  }
  for (const [field, spec] of Object.entries(def.fields)) {
    const value = rec.metadata?.[field];
    if (!(spec as { unique?: boolean }).unique || value === undefined || value === null || typeof value === "object") continue;
    const taken = own(ofType(" AND json_extract(n.metadata, ?) = ?", `$.${field}`, value as SQLQueryBindings));
    if (taken) return `the vault's ${def.type} "${taken.path ?? taken.id}" already has ${field} ${JSON.stringify(value)}`;
  }
  return null;
}

/**
 * The lower-cased names of every type under the legacy `skill` type, at any depth, from a format 1/2 export's schema
 * files (`parent_names`). migrateToV34 collects the same set from the vault's own types.
 */
function legacySkillSubtypes(schemas: Record<string, unknown>[]): Set<string> {
  const childrenByParent = new Map<string, string[]>();
  for (const fm of schemas) {
    if (typeof fm.name !== "string" || !Array.isArray(fm.parent_names)) continue;
    for (const p of fm.parent_names) {
      if (typeof p !== "string") continue;
      const key = p.toLowerCase();
      const list = childrenByParent.get(key);
      if (list) list.push(fm.name.toLowerCase());
      else childrenByParent.set(key, [fm.name.toLowerCase()]);
    }
  }
  const out = new Set<string>();
  const stack = ["skill"];
  while (stack.length > 0) {
    for (const child of childrenByParent.get(stack.pop()!) ?? []) {
      if (child === "skill" || out.has(child)) continue;
      out.add(child);
      stack.push(child);
    }
  }
  return out;
}

/**
 * The export format an export's `.parachute/vault.yaml` text states (1 when it names none), or why this program
 * can't read it. Pure, so a caller checks an export before it makes anything for it (T-700 P1-5: a restore made the
 * new vault first, then the import refused the format, and the empty vault stayed).
 */
export function readExportFormat(vaultYaml: string): { format: number } | { problem: string } {
  const version = parseFrontmatter(`---\n${vaultYaml}${vaultYaml.endsWith("\n") ? "" : "\n"}---\n`).frontmatter.export_format_version;
  if (version === undefined) return { format: 1 };
  if (typeof version !== "number" || !READABLE_FORMATS.includes(version)) {
    return {
      problem:
        `this export is format ${String(version)}; this program reads ${READABLE_FORMATS.slice(0, -1).join(", ")} and ${READABLE_FORMATS[READABLE_FORMATS.length - 1]}. ` +
        `Update Parachute, or export it again with an older program.`,
    };
  }
  return { format: version };
}

/** A vault's id as vault-id.ts makes it: a random UUID. */
const VAULT_ID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The `vault_id` declared in an export's `.parachute/vault.yaml`, or null when there is none or it isn't one a vault
 * makes (a random UUID, vault-id.ts). An id of any other shape was written by hand or tampered with: an import reads
 * it as no id, so the vault never takes it and the export's link scopes aren't kept.
 */
export function readExportVaultId(vaultYaml: string): string | null {
  const id = parseFrontmatter(`---\n${vaultYaml}${vaultYaml.endsWith("\n") ? "" : "\n"}---\n`).frontmatter.vault_id;
  return typeof id === "string" && VAULT_ID_SHAPE.test(id) ? id : null;
}

function exportFormatOf(source: ImportSource): number {
  let text: string;
  try {
    text = source.readContentFile(`${SIDECAR_DIR}/vault.yaml`);
  } catch {
    return 1;
  }
  const r = readExportFormat(text);
  if ("problem" in r) throw new Error(r.problem);
  return r.format;
}

interface ParseResult {
  value: Record<string, unknown>;
  consumed: number; // number of lines consumed (for nested blocks)
}

/**
 * Parse a YAML block at a given indent depth. Returns the parsed object
 * plus the line count consumed (so callers can advance past nested blocks).
 *
 * The parser handles the shapes the emitter produces. Unknown shapes
 * (anchors, references, multi-document streams, multi-line strings) are
 * not supported — out of scope for the export format.
 */
function parseBlock(text: string, baseIndent: number, reading: ScalarReading, warn?: (message: string) => void): ParseResult {
  const lines = text.split("\n");
  const result: Record<string, unknown> = {};
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (line.trim() === "") { i++; continue; }
    // Skip `#`-comment lines (contract C3 / §1.2). A comment at the
    // block's base level is not a key line; the parser must step over it.
    if (line.trimStart().startsWith("#")) { i++; continue; }
    const indent = countLeadingSpaces(line);
    if (indent < baseIndent) break;
    if (indent > baseIndent) { i++; continue; } // shouldn't happen at this level

    // Key regex (contract C2 / §1.2): dots allowed in keys, optional
    // whitespace before the colon (`created.at:` / `key :` both parse).
    const kv = matchKey(line.slice(baseIndent), false);
    if (!kv) { unreadableKey(line.slice(baseIndent), warn); i++; continue; }
    const key = kv.key;
    const valueText = kv.rest.trim();

    if (valueText === "") {
      // Block-form value follows. Could be either an object or an array.
      // Determine by peeking at the next non-blank line's first
      // non-whitespace character — `-` ⇒ array, otherwise object.
      const peekIdx = peekNextContent(lines, i + 1);
      if (peekIdx === -1) {
        result[key] = "";
        i++;
        continue;
      }
      const peekLine = lines[peekIdx]!;
      const peekIndent = countLeadingSpaces(peekLine);
      if (peekIndent <= baseIndent) {
        // No nested content — empty value.
        result[key] = "";
        i++;
        continue;
      }
      if (peekLine.slice(peekIndent).startsWith("- ")) {
        const { value, consumed } = parseArrayBlock(lines, i + 1, peekIndent, reading, warn);
        result[key] = value;
        i = i + 1 + consumed;
      } else {
        const block = lines.slice(i + 1).join("\n");
        const { value, consumed } = parseBlock(block, peekIndent, reading, warn);
        result[key] = value;
        i = i + 1 + consumed;
      }
    } else {
      result[key] = parseScalarOrInline(valueText, reading);
      i++;
    }
  }
  return { value: result, consumed: i };
}

/**
 * A `key: value` line's key and the text after the colon. A plain word key
 * (`[\w][\w.-]*`, what every exporter wrote before #75) or a single- or
 * double-quoted key (what the exporter writes for any other key). `strict` is
 * the list-item rule: the colon needs a space or the end of the line after it,
 * so `- https://x` stays a string. Anything else is null: the caller reports it.
 */
function matchKey(s: string, strict: boolean): { key: string; rest: string } | null {
  const plain = (strict ? /^([\w][\w.-]*)\s*:(?:\s+(.*))?$/ : /^([\w][\w.-]*)\s*:\s*(.*)$/).exec(s);
  if (plain) return { key: plain[1]!, rest: plain[2] ?? "" };
  const quoted = (strict ? /^('(?:[^']|'')*'|"(?:[^"\\]|\\.)*")\s*:(?:\s+(.*))?$/ : /^('(?:[^']|'')*'|"(?:[^"\\]|\\.)*")\s*:\s*(.*)$/).exec(s);
  if (quoted) return { key: String(unquoteYaml(quoted[1]!)), rest: quoted[2] ?? "" };
  return null;
}

/** A line at a key's place that no key rule takes: say so, with the key as far as it can be told, instead of dropping it. */
function unreadableKey(line: string, warn?: (message: string) => void): void {
  const text = line.trim();
  const colon = text.search(/:(?:\s|$)/);
  warn?.(`cannot read the key ${JSON.stringify(colon > 0 ? text.slice(0, colon) : text)}: quote it ('key': value), the line was skipped`);
}

function peekNextContent(lines: string[], from: number): number {
  for (let i = from; i < lines.length; i++) {
    if (lines[i]!.trim() !== "") return i;
  }
  return -1;
}

function countLeadingSpaces(s: string): number {
  let n = 0;
  while (n < s.length && s[n] === " ") n++;
  return n;
}

/**
 * Parse an array block: lines starting with `- ` at `arrayIndent`.
 * Returns the array + lines consumed.
 *
 * Each `- ` introduces an item:
 *   - `- value` → scalar item.
 *   - `- key: value` (with possible following indented keys) → object item.
 */
function parseArrayBlock(
  lines: string[],
  start: number,
  arrayIndent: number,
  reading: ScalarReading,
  warn?: (message: string) => void,
): { value: unknown[]; consumed: number } {
  const result: unknown[] = [];
  let i = start;
  while (i < lines.length) {
    const line = lines[i]!;
    if (line.trim() === "") { i++; continue; }
    const indent = countLeadingSpaces(line);
    if (indent < arrayIndent) break;
    if (indent > arrayIndent) { i++; continue; }
    if (!line.slice(indent).startsWith("- ")) break;

    // First content after `- `.
    const after = line.slice(indent + 2).trim();
    // Is this a scalar item (`- foo`) or an object item (`- key: value`)?
    // Key regex matches parseBlock's (contract C2): dots + optional space. As
    // in YAML, a key's colon has a space or the end of the line after it, so
    // `- https://x` and `- 2027-02-03T17:00:00Z` are strings. The exporter wrote
    // those unquoted until T-395, and this is what restores those exports. An
    // object whose first key holds a colon (older exports didn't quote keys) still reads as
    // it always did, or the keys under it are lost: a string item never has
    // lines under it, and every exporter quotes a string holding `: `.
    // A list inside a list: `- - a`. Read it as a list at the column where the inner `- ` sits.
    // A lone `-` is not one (it stays the string "-", as it always read); only `- x` is.
    if (after.startsWith("- ")) {
      lines[i] = " ".repeat(indent + 2) + after; // in place: this line is read once, here
      const { value, consumed } = parseArrayBlock(lines, i, indent + 2, reading, warn);
      if (consumed > 0) {
        result.push(value);
        i += consumed;
        continue;
      }
      lines[i] = line; // nothing read: take it as a plain item, and move on
    }
    const nextLine = peekNextContent(lines, i + 1);
    const cannotBeString = /:\s/.test(after) || (nextLine !== -1 && countLeadingSpaces(lines[nextLine]!) > indent);
    const objMatch = matchKey(after, true) ?? (cannotBeString ? matchKey(after, false) : null);
    if (!objMatch) {
      result.push(parseScalarOrInline(after, reading));
      i++;
      continue;
    }

    // Object item. Build a fake block: the first line becomes a key at
    // indent+2, and subsequent lines at indent+2 are siblings. We
    // synthesize a normalized block string and recurse.
    const itemIndent = indent + 2;
    const itemKey = objMatch.key;
    const itemValue = objMatch.rest.trim();
    const itemObj: Record<string, unknown> = {};
    if (itemValue === "") {
      // First key's value is a nested block — look at next line.
      const peekIdx = peekNextContent(lines, i + 1);
      if (peekIdx !== -1) {
        const peekLine = lines[peekIdx]!;
        const peekIndent = countLeadingSpaces(peekLine);
        if (peekIndent > itemIndent) {
          // Nested block under this first key.
          if (peekLine.slice(peekIndent).startsWith("- ")) {
            const { value, consumed } = parseArrayBlock(lines, i + 1, peekIndent, reading, warn);
            itemObj[itemKey] = value;
            i = i + 1 + consumed;
          } else {
            const block = lines.slice(i + 1).join("\n");
            const { value, consumed } = parseBlock(block, peekIndent, reading, warn);
            itemObj[itemKey] = value;
            i = i + 1 + consumed;
          }
        } else {
          itemObj[itemKey] = "";
          i++;
        }
      } else {
        itemObj[itemKey] = "";
        i++;
      }
    } else {
      itemObj[itemKey] = parseScalarOrInline(itemValue, reading);
      i++;
    }

    // Continue consuming sibling keys at itemIndent that aren't `- `-prefixed.
    while (i < lines.length) {
      const sib = lines[i]!;
      if (sib.trim() === "") { i++; continue; }
      const sibIndent = countLeadingSpaces(sib);
      if (sibIndent !== itemIndent) break;
      if (sib.slice(sibIndent).startsWith("- ")) break;
      const sibKv = matchKey(sib.slice(sibIndent), false);
      if (!sibKv) {
        if (sib.trimStart().startsWith("#")) { i++; continue; }
        unreadableKey(sib.slice(sibIndent), warn);
        i++;
        continue;
      }
      const sibKey = sibKv.key;
      const sibValue = sibKv.rest.trim();
      if (sibValue === "") {
        const peekIdx = peekNextContent(lines, i + 1);
        if (peekIdx !== -1) {
          const peekLine = lines[peekIdx]!;
          const peekIndent = countLeadingSpaces(peekLine);
          if (peekIndent > itemIndent) {
            if (peekLine.slice(peekIndent).startsWith("- ")) {
              const { value, consumed } = parseArrayBlock(lines, i + 1, peekIndent, reading, warn);
              itemObj[sibKey] = value;
              i = i + 1 + consumed;
            } else {
              const block = lines.slice(i + 1).join("\n");
              const { value, consumed } = parseBlock(block, peekIndent, reading, warn);
              itemObj[sibKey] = value;
              i = i + 1 + consumed;
            }
            continue;
          }
        }
        itemObj[sibKey] = "";
        i++;
      } else {
        itemObj[sibKey] = parseScalarOrInline(sibValue, reading);
        i++;
      }
    }

    result.push(itemObj);
  }
  return { value: result, consumed: i - start };
}

/**
 * Quote-aware split of an inline-array body on top-level commas
 * (contract C4 / §1.2). A comma inside a single- or double-quoted string
 * does not separate items, so `"a, b", c` → `['"a, b"', 'c']`. Quote
 * chars are preserved in the parts; `parseScalarOrInline` strips them via
 * `unquote`. Mirrors the web parser's `splitInlineArray`.
 */
function splitInlineArray(inner: string): string[] {
  const parts: string[] = [];
  let buf = "";
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (quote) {
      buf += ch;
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      buf += ch;
    } else if (ch === ",") {
      parts.push(buf);
      buf = "";
    } else {
      buf += ch;
    }
  }
  parts.push(buf);
  return parts;
}

/**
 * Parse a scalar or inline form (`[a, b]`, `{ k: v }`). Used for the
 * value portion of `key: value` lines.
 */
function parseScalarOrInline(s: string, reading: ScalarReading): unknown {
  if (reading !== "yaml" && isNonEmptyFlow(s)) return s;
  if (s.startsWith("[") && s.endsWith("]")) {
    const inner = s.slice(1, -1).trim();
    if (inner === "") return [];
    // Quote-aware split (contract C4 / §1.2): a comma inside a quoted
    // string is NOT an item separator, so `["a, b", c]` → 2 items, not 3.
    // Matches the web parser's `splitInlineArray`.
    return splitInlineArray(inner).map((part) => parseScalarOrInline(part.trim(), reading));
  }
  if (s.startsWith("{") && s.endsWith("}")) {
    const inner = s.slice(1, -1).trim();
    if (inner === "") return {};
    const out: Record<string, unknown> = {};
    // Simple split on `, ` — sufficient for our emitter's shape (no
    // nested commas at this level since nested objects use block form).
    for (const part of inner.split(",")) {
      const m = part.trim().match(/^([\w][\w-]*):\s*(.*)$/);
      if (m) out[m[1]!] = parseScalarOrInline(m[2]!.trim(), reading);
    }
    return out;
  }
  return unquote(s, reading);
}

function isNonEmptyFlow(s: string): boolean {
  const open = s[0];
  if (open !== "[" && open !== "{") return false;
  return s.endsWith(open === "[" ? "]" : "}") && s.slice(1, -1).trim() !== "";
}

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\n\r\t\v\f\x00-\x08\x0e-\x1f]/;

/** The old exporter's `needsQuote` (before 2ca5178): no flow or quote starters. */
function oldExporterNeedsQuote(s: string): boolean {
  if (s === "" || s !== s.trim()) return true;
  if (s === "true" || s === "false" || s === "null") return true;
  if (/^-?\d+(\.\d+)?$/.test(s)) return true;
  if (/^[-?:&*!|>%@`#]/.test(s)) return true;
  if (s.includes(": ") || s.includes(" #")) return true;
  return CONTROL_CHARS.test(s);
}

function unquote(s: string, reading: ScalarReading): unknown {
  const value = unquoteYaml(s);
  // Format 2 quotes every string that looks like a number, so a plain `1e+21` is the number JSON.stringify wrote.
  if (reading === "export-2" && value === s && /^-?\d+(?:\.\d+)?[eE][-+]?\d+$/.test(s)) return Number(s);
  if (reading !== "old-export" || s.length < 2 || typeof value !== "string") return value;
  // A quoted scalar the old exporter could not have written is the literal
  // string: it single-quoted only what its needsQuote asked for (and not
  // control characters), and double-quoted only control characters.
  if (s.startsWith("'") && s.endsWith("'") && !(oldExporterNeedsQuote(value) && !CONTROL_CHARS.test(value))) return s;
  if (s.startsWith('"') && s.endsWith('"') && !CONTROL_CHARS.test(value)) return s;
  return value;
}

function unquoteYaml(s: string): unknown {
  if (s.startsWith("'") && s.endsWith("'")) {
    return s.slice(1, -1).replace(/''/g, "'");
  }
  if (s.startsWith('"') && s.endsWith('"')) {
    // Double-quoted form with escape sequences — the shape the emitter
    // produces for strings containing newlines / control characters
    // (vault#317 F1). Decode the escapes the emitter emits:
    // `\\` `\"` `\n` `\r` `\t` `\v` `\f` `\xNN`. TODO: YAML 1.2 defines
    // additional escapes (`\0` `\a` `\e` `\N` `\_` `\L` `\P` `\u<4hex>`
    // `\U<8hex>`) — the emitter never produces them, but legacy
    // vault.yaml / schema files might. Add when a real case lands.
    const body = s.slice(1, -1);
    let out = "";
    let i = 0;
    while (i < body.length) {
      const ch = body[i]!;
      if (ch === "\\" && i + 1 < body.length) {
        const next = body[i + 1]!;
        switch (next) {
          case "\\": out += "\\"; i += 2; continue;
          case "\"": out += "\""; i += 2; continue;
          case "n":  out += "\n"; i += 2; continue;
          case "r":  out += "\r"; i += 2; continue;
          case "t":  out += "\t"; i += 2; continue;
          case "v":  out += "\v"; i += 2; continue;
          case "f":  out += "\f"; i += 2; continue;
          case "0":  out += "\0"; i += 2; continue;
          case "a":  out += "\x07"; i += 2; continue;
          case "b":  out += "\b"; i += 2; continue;
          case "e":  out += "\x1b"; i += 2; continue;
          case "/":  out += "/"; i += 2; continue;
          case " ":  out += " "; i += 2; continue;
          case "N":  out += "\u0085"; i += 2; continue;
          case "_":  out += "\u00a0"; i += 2; continue;
          case "L":  out += "\u2028"; i += 2; continue;
          case "P":  out += "\u2029"; i += 2; continue;
          case "u":
          case "U": {
            const width = next === "u" ? 4 : 8;
            const hex = body.slice(i + 2, i + 2 + width);
            if (hex.length === width && /^[0-9a-fA-F]+$/.test(hex) && parseInt(hex, 16) <= 0x10ffff) {
              out += String.fromCodePoint(parseInt(hex, 16));
              i += 2 + width;
              continue;
            }
            out += ch + next;
            i += 2;
            continue;
          }
          case "x": {
            const hex = body.slice(i + 2, i + 4);
            if (/^[0-9a-fA-F]{2}$/.test(hex)) {
              out += String.fromCharCode(parseInt(hex, 16));
              i += 4;
              continue;
            }
            // Malformed escape — fall through, treat as literal.
            out += ch;
            i += 1;
            continue;
          }
          default:
            // Unknown escape — preserve literally; future-proof against
            // additional YAML escapes we don't yet decode.
            out += ch + next;
            i += 2;
            continue;
        }
      }
      out += ch;
      i += 1;
    }
    return out;
  }
  if (s === "true") return true;
  if (s === "false") return false;
  if (s === "null") return null;
  if (/^-?\d+$/.test(s)) return parseInt(s, 10);
  if (/^-?\d+\.\d+$/.test(s)) return parseFloat(s);
  return s;
}

// ---------------------------------------------------------------------------
// Directory walking — shared with obsidian.ts
// ---------------------------------------------------------------------------

/**
 * Markdown-file classification (contract §1.7). Case-insensitive `.md`
 * OR `.markdown`. `.mdx`, `.txt`, etc. are NOT markdown for the importer.
 * Identical to the web parser's classifier.
 */
export function isMarkdownExtension(path: string): boolean {
  return /\.(md|markdown)$/i.test(path);
}

/**
 * Named intake-excluded directory/entry segments (contract §1.9). The
 * generic `startsWith(".")` rule below subsumes the dot-prefixed ones;
 * the named set is kept explicit for readability + to cover
 * `__MACOSX`/`node_modules` (which do not start with ".").
 */
const EXCLUDED_SEGMENTS = new Set([
  ".obsidian",
  ".trash",
  ".git",
  ".parachute",
  "__MACOSX",
  "node_modules",
]);

/**
 * Intake (file-selection) exclusion (contract §1.9). Excludes a source
 * path if ANY `/`-segment is a named-excluded entry OR starts with "."
 * (generic dotfile/dotdir). Applied identically by both parsers before
 * parsing. The generic dot rule means legit dot-prefixed user files
 * (`.daily-note.md`) ARE excluded — the chosen, consistent behavior.
 */
export function isExcludedPath(sourcePath: string): boolean {
  for (const segment of sourcePath.split("/")) {
    if (segment === "") continue;
    if (EXCLUDED_SEGMENTS.has(segment)) return true;
    if (segment.startsWith(".")) return true;
  }
  return false;
}

/** Recursively list all .md / .markdown files in a directory, excluding
 *  hidden + named-internal dirs per the canonical `isExcludedPath` rule
 *  (`.parachute/`, `.obsidian/`, `node_modules`, …). Legacy import path. */
export function walkMarkdownFiles(dir: string): string[] {
  const results: string[] = [];
  function walk(current: string) {
    for (const entry of readdirSync(current)) {
      // Per-segment exclusion: the named set + generic dotfile rule.
      if (EXCLUDED_SEGMENTS.has(entry) || entry.startsWith(".")) continue;
      const full = join(current, entry);
      const stat = statSync(full);
      if (stat.isDirectory()) walk(full);
      else if (stat.isFile() && isMarkdownExtension(entry)) results.push(full);
    }
  }
  walk(dir);
  return results.sort();
}

/**
 * Recursively list all content files in a portable-md export (vault#328).
 * Same dot-dir exclusion as `walkMarkdownFiles` — sidecar metadata under
 * `.parachute/` is reached separately by the importer. Files with no
 * extension are skipped (no way to tell what they are; vault doesn't
 * write extensionless notes by design).
 *
 * `skipSymlinks` (the importer): a symlinked file or folder is not listed
 * or entered, so a link in a cloned repo can't lead the walk off-tree
 * (T-419). The exporter's orphan prune walks without it and guards each
 * removal with `realpathSync` instead.
 */
export function walkContentFiles(dir: string, opts: { skipSymlinks?: boolean } = {}): string[] {
  const results: string[] = [];
  const statOf = opts.skipSymlinks ? lstatSync : statSync;
  function walk(current: string) {
    for (const entry of readdirSync(current)) {
      if (entry.startsWith(".")) continue;
      if (entry === "node_modules") continue;
      const full = join(current, entry);
      const stat = statOf(full);
      if (stat.isDirectory()) walk(full);
      else if (stat.isFile() && extname(entry).length > 0) results.push(full);
    }
  }
  walk(dir);
  return results.sort();
}

/**
 * Canonical inline-tag regex (contract §1.3). `#` at line-start or after
 * whitespace; body chars `[A-Za-z0-9_/-]` (slash for hierarchy); the tag
 * MUST contain ≥1 non-numeric char (the middle `[A-Za-z_/-]`), so `#2024`
 * is NOT a tag but `#v2`, `#2024-plan`, `#area/sub` are. Identical to the
 * web parser's `INLINE_HASHTAG`.
 */
const INLINE_TAG_REGEX = /(?:^|\s)#([A-Za-z0-9_/-]*[A-Za-z_/-][A-Za-z0-9_/-]*)/g;

/**
 * Normalize + slug-validate a tag value (contract §1.4). Shared by inline
 * tag extraction and frontmatter tag extraction (obsidian.ts re-exports
 * this) so both surfaces validate identically. Returns null when the
 * value is unusable (non-string non-scalar, empty, or fails slug rules).
 */
export function normalizeTagValue(v: unknown): string | null {
  if (typeof v === "number" || typeof v === "boolean") {
    return String(v).toLowerCase();
  }
  if (typeof v !== "string") return null;
  const stripped = v.trim().replace(/^#/, "").toLowerCase();
  if (stripped === "") return null;
  // Slug-validate: lowercase alnum, underscore, hyphen, slash (hierarchy).
  if (!/^[a-z0-9_/-]+$/.test(stripped)) return null;
  return stripped;
}

/** Extract inline #tags from markdown content. Excludes tags in code blocks. */
export function extractInlineTags(content: string): string[] {
  let stripped = content.replace(/```[\s\S]*?```/g, "");
  stripped = stripped.replace(/`[^`\n]+`/g, "");
  const tags = new Set<string>();
  const regex = new RegExp(INLINE_TAG_REGEX.source, INLINE_TAG_REGEX.flags);
  let match: RegExpExecArray | null;
  while ((match = regex.exec(stripped)) !== null) {
    const tag = normalizeTagValue(match[1]!);
    if (tag) tags.add(tag);
  }
  return [...tags];
}
