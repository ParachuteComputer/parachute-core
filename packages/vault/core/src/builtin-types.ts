/**
 * Parachute's 16 built-in types (T-643; `parachute/notification` T-668, DESIGN-TYPE-SYSTEM-AND-PRIMITIVES §§4, 5, 6, 8).
 * Pure module: no database or door imports, so core, box, cloud, and tests share one source of truth.
 *
 * A schema-34 vault keeps Parachute's own records under built-in types (`parachute/<name>`) with flat top-level
 * fields (`slug` for old `id`). `reshape(record)` is the single pure transform used by `migrateToV34`, version
 * restore, and format 1/2 import. It matches App Phase 1 (`src/vault/builtins.ts`) identically on every built-in
 * field, rename (`notNew` -> `not_new`, `hiddenVaults` -> `hidden_vaults`), drop (`bar`, `start`, `app`),
 * joined `subject` (`<hub>|<vault>|<record>|<applet>`), and clash -> `parachute/held`.
 */

import { normalizePath } from "./paths.js";
import { nearestName, stripTagHash } from "./tag-hierarchy.js";

export type BuiltinType =
  | "parachute/applet"
  | "parachute/component"
  | "parachute/setup"
  | "parachute/theme"
  | "parachute/frame"
  | "parachute/view"
  | "parachute/skill"
  | "parachute/settings"
  | "parachute/applet-settings"
  | "parachute/pointer"
  | "parachute/receipt"
  | "parachute/approval"
  | "parachute/keys"
  | "parachute/allowed"
  | "parachute/held"
  | "parachute/notification";

export type BuiltinAudience = "builder" | "plumbing";
export type BuiltinClass = "open" | "builder" | "admin" | "shell" | "trust";

export type FieldTypeName =
  | "string"
  | "number"
  | "integer"
  | "boolean"
  | "date"
  | "reference"
  | "object"
  | "json";

/** Unified field spec (§2.5) used by built-in schemas and structured user types. */
export interface StructuredFieldSpec {
  type: FieldTypeName;
  many?: true;
  cardinality?: "one" | "many";
  fields?: Readonly<Record<string, StructuredFieldSpec>>;
  open?: boolean;
  key?: readonly string[];
  enum?: readonly string[];
  required?: boolean;
  strict?: boolean;
  default?: unknown;
  indexed?: boolean;
  description?: string;
  target_types?: readonly string[];
  target_tags?: readonly string[];
  unique?: true;
  since?: number;
  ask?: true;
  gate?: true;
}

export type BlobSpec =
  | {
      name: string;
      /** Older blob keys the same record used, tried in order after `name` (`bundle:` then `app:` for a setup). */
      older?: readonly string[];
      keys: readonly string[] | "all";
      slug: boolean;
      rename?: Readonly<Record<string, string>>;
      drop?: readonly string[];
      joinedSubject?: true;
    }
  | { name: string; event: true };

export interface BuiltinDef {
  type: BuiltinType;
  description: string;
  /** Old names in pre-v34 vaults, preferred first. Plain words (`applet`, `component`) only count with their blob. */
  legacy: readonly string[];
  blob: BlobSpec | null;
  audience: BuiltinAudience;
  cls: BuiltinClass;
  singleton?: true;
  pinned?: { exact: string } | { prefix: string };
  extensions?: readonly string[];
  /** True for most built-ins (unknown top-level fields kept & ignored); false for trust records and notifications (refused). */
  openTopLevel: boolean;
  /**
   * The record is fixed at create: the type can't be added to an existing record or taken off, and after create only
   * these fields may change (T-668: `parachute/notification`, `["read_at"]`). Enforced in the store.
   */
  sealed?: readonly string[];
  /** Records carry an `expires_at` and the vault's upkeep deletes them once it passes (store `purgeExpiredNotifications`). */
  expires?: true;
  /** False: records are never queued for embedding (the write hook and the pending-embeddings query skip them). */
  embed?: false;
  body: string;
  fields: Readonly<Record<string, StructuredFieldSpec>>;
}

/** Highest app level whose registry fields this engine knows (§2.5). Records with `needs` above this are stored with unknown fields kept + warned. */
export const ENGINE_APP_LEVEL = 16;

export const APPLET_BLOB_KEYS = ["contract", "id", "name", "glyph", "note", "access", "reach", "search", "screens"] as const;
export const COMPONENT_BLOB_KEYS = ["contract", "id", "name", "glyph", "note", "props", "access"] as const;
export const POINTER_BLOB_KEYS = ["hub", "vault", "record", "kind", "id", "name", "code"] as const;
export const ALLOWED_BLOB_KEYS = [
  "v", "subject", "allowed", "code", "src", "asks", "face", "others", "runs", "from", "at", "expires", "held",
] as const;

const ACCESS_FIELD: StructuredFieldSpec = {
  type: "object",
  many: true,
  ask: true,
  gate: true,
  since: 1,
  fields: {
    vault: { type: "string", required: true },
    allow: {
      type: "object",
      many: true,
      key: ["path"],
      // the app's manifest.ts also reads `type` and `own` (Uni-style sealed manifests carry `own: false`)
      fields: {
        path: { type: "string", required: true },
        verbs: { type: "string", many: true, enum: ["read", "create", "update"] },
        type: { type: "string" },
        own: { type: "boolean" },
      },
    },
  },
};

const THEME_FIELDS: Readonly<Record<string, StructuredFieldSpec>> = {
  // v1 themes say almanac/book/daylight, which the app still reads, so no enum here
  look: { type: "string", since: 1 },
  scheme: { type: "string", enum: ["system", "light", "dark"], since: 1 },
  accent: { type: "string", since: 1 },
  corners: { type: "string", enum: ["sharp", "soft", "round"], since: 1 },
  // v1: comfortable/spacious, still read by the app
  density: { type: "string", since: 1 },
  motion: { type: "string", enum: ["flowing", "still"], since: 1 },
  daylight: { type: "boolean", since: 1 },
  fonts: {
    type: "object",
    since: 1,
    fields: {
      serif: { type: "string" },
      sans: { type: "string" },
      mono: { type: "string" },
      display: { type: "string" },
    },
  },
  colors: { type: "object", open: true, since: 1 },
  dark: { type: "object", open: true, since: 1 },
};

export const BUILTINS: readonly BuiltinDef[] = [
  {
    type: "parachute/applet",
    description: "An interactive applet that runs inside Parachute.",
    legacy: ["applet"],
    blob: { name: "applet", keys: APPLET_BLOB_KEYS, slug: true },
    audience: "builder",
    cls: "admin",
    extensions: ["tsx", "jsx", "html"],
    openTopLevel: true,
    body: "Applet source code (tsx, jsx, or html).",
    fields: {
      contract: { type: "integer", required: true, since: 1 },
      slug: { type: "string", required: true, unique: true, since: 1 },
      name: { type: "string", required: true, since: 1 },
      glyph: { type: "string", since: 1 },
      note: { type: "string", since: 1 },
      access: ACCESS_FIELD,
      reach: { type: "string", many: true, enum: ["voice"], ask: true, gate: true, since: 1 },
      search: {
        type: "object",
        many: true,
        ask: true,
        gate: true,
        since: 1,
        fields: {
          what: { type: "string", required: true },
          vault: { type: "string" },
          type: { type: "string" },
          path: { type: "string" },
        },
      },
      // the app's manifest.ts: a list of {id, name} (spec §4.3 said string; the app is the authority on its shapes)
      screens: {
        type: "object",
        many: true,
        key: ["id"],
        since: 1,
        fields: { id: { type: "string", required: true }, name: { type: "string", required: true } },
      },
      opens: {
        type: "object",
        many: true,
        key: ["type", "path"],
        ask: true,
        gate: true,
        since: 1,
        fields: {
          type: { type: "string", required: true },
          path: { type: "string", required: true },
          screen: { type: "string" },
        },
      },
      app: {
        type: "string",
        many: true,
        ask: true,
        gate: true,
        since: 1,
        enum: ["recent", "pins", "open", "links", "pictures", "save", "attach", "storage", "vaults", "sharing", "copy", "changes"],
      },
      services: {
        type: "object",
        many: true,
        key: ["id"],
        ask: true,
        gate: true,
        since: 1,
        // The app's services.ts reads more per kind (publish kinds, private {kind, d, t}, rooms, approvals {from},
        // notify {…}, an http service's approve/join): its identity is checked here, the rest is the app's to judge.
        open: true,
        fields: {
          id: { type: "string", required: true },
          kind: { type: "string", required: true, enum: ["nostr-relay", "http"] },
          url: { type: "string", required: true },
          publish: { type: "json" },
          media: { type: "json" },
          private: { type: "json" },
          rooms: { type: "json" },
          approvals: { type: "json" },
          notify: { type: "json" },
          auth: { type: "string" },
        },
      },
      embeds: {
        type: "object",
        many: true,
        key: ["name"],
        ask: true,
        gate: true,
        since: 1,
        fields: {
          name: { type: "string", required: true },
          record: { type: "string", required: true },
          props: { type: "object", open: true },
        },
      },
      signals: {
        type: "object",
        many: true,
        key: ["id"],
        ask: true,
        gate: true,
        since: 1,
        fields: {
          id: { type: "string", required: true },
          name: { type: "string", required: true },
          // a service signal {service, feed?} or a vault signal {vault, path, type?, others?} (the app's signals.ts)
          from: { type: "object", required: true, open: true },
          via: { type: "string" },
        },
      },
      techne: {
        type: "object",
        ask: true,
        gate: true,
        since: 1,
        fields: {
          at: { type: "string", required: true },
          can: { type: "string", many: true },
          circles: { type: "json", many: true },
        },
      },
      settings: {
        type: "object",
        since: 1,
        fields: {
          name: { type: "string", required: true },
          screen: { type: "string", required: true },
        },
      },
      // the app ignores a value it doesn't know (discovery.ts), so no enum
      pick: { type: "string", ask: true, gate: true, since: 1 },
      needs: { type: "integer", since: 1 },
      copied_from: {
        type: "object",
        since: 1,
        fields: {
          publisher: { type: "string", required: true },
          applet: { type: "string", required: true },
          version: { type: "integer", required: true },
          at: { type: "string", required: true },
        },
      },
    },
  },
  {
    type: "parachute/component",
    description: "A reusable visual component embedded by applets.",
    legacy: ["component"],
    blob: { name: "component", keys: COMPONENT_BLOB_KEYS, slug: true },
    audience: "builder",
    cls: "builder",
    openTopLevel: true,
    body: "Component source code.",
    fields: {
      contract: { type: "integer", required: true, since: 1 },
      slug: { type: "string", required: true, unique: true, since: 1 },
      name: { type: "string", required: true, since: 1 },
      glyph: { type: "string", since: 1 },
      note: { type: "string", since: 1 },
      props: { type: "object", open: true, since: 1 },
      access: ACCESS_FIELD,
      needs: { type: "integer", since: 1 },
    },
  },
  {
    // Called a bundle until T-734 (12-14): `parachute/bundle` (a schema-34/35 name) is a legacy name like the
    // pre-v34 tags; ensureBuiltinTypes moves its type row and records to `parachute/setup` in place.
    type: "parachute/setup",
    description: "A personal setup: bar layout, groups, start screen, and optional theme.",
    legacy: ["parachute-setup", "parachute/bundle", "parachute-bundle", "parachute-app"],
    blob: { name: "setup", older: ["bundle", "app"], keys: "all", slug: true },
    audience: "builder",
    cls: "builder",
    openTopLevel: true,
    body: "Plain-English summary of the setup.",
    fields: {
      contract: { type: "integer", required: true, since: 1 },
      slug: { type: "string", required: true, unique: true, since: 1 },
      name: { type: "string", since: 1 },
      glyph: { type: "string", since: 1 },
      note: { type: "string", since: 1 },
      look: { type: "string", enum: ["notes", "launcher"], since: 1 },
      sources: {
        type: "object",
        many: true,
        key: ["hub", "vault", "applet"],
        since: 1,
        fields: {
          hub: { type: "string" },
          vault: { type: "string", required: true },
          applet: { type: "string", required: true },
        },
      },
      everywhere: { type: "boolean", since: 1 },
      hide: {
        type: "object",
        many: true,
        key: ["hub", "vault", "applet"],
        since: 1,
        fields: {
          hub: { type: "string" },
          vault: { type: "string", required: true },
          applet: { type: "string", required: true },
        },
      },
      bar: {
        type: "object",
        many: true,
        since: 1,
        fields: {
          hub: { type: "string" },
          vault: { type: "string" },
          applet: { type: "string" },
          screen: { type: "string", enum: ["home", "connect"] },
          shipped: { type: "string" },
        },
      },
      // named sets of places the app shows together (a grouped bar spot, a sidebar section); a place is shaped like a `bar` entry
      groups: {
        type: "object",
        many: true,
        since: 1,
        fields: {
          name: { type: "string", required: true },
          glyph: { type: "string" },
          places: {
            type: "object",
            many: true,
            fields: {
              hub: { type: "string" },
              vault: { type: "string" },
              applet: { type: "string" },
              screen: { type: "string", enum: ["home", "connect"] },
              shipped: { type: "string" },
            },
          },
        },
      },
      start: {
        type: "object",
        since: 1,
        fields: {
          hub: { type: "string" },
          vault: { type: "string", required: true },
          applet: { type: "string", required: true },
        },
      },
      opens: {
        type: "object",
        many: true,
        key: ["type"],
        since: 1,
        fields: {
          type: { type: "string", required: true },
          hub: { type: "string" },
          vault: { type: "string", required: true },
          // null: open in the vault itself (the app's setup reader, bundles.ts before T-734)
          applet: { type: "string" },
        },
      },
      keep: { type: "json", since: 1 },
      security: {
        type: "object",
        since: 1,
        // an older record's `approve` is `code` before levels existed (the app's levelRules.ts)
        open: true,
        fields: {
          approvals: { type: "string", enum: ["none", "unlock", "passcode"] },
          code: { type: "string", enum: ["none", "unlock", "passcode"] },
          join: { type: "string", enum: ["none", "unlock", "passcode"] },
          idle: { type: "integer" },
        },
      },
      publishers: {
        type: "object",
        many: true,
        key: ["url"],
        since: 1,
        fields: {
          url: { type: "string", required: true },
          applets: { type: "string", many: true },
        },
      },
      // a theme written by an older app keeps v1 keys (`appearance`, `tokens`) the app still reads
      theme: { type: "object", since: 1, open: true, fields: THEME_FIELDS },
      live: {
        type: "object",
        since: 1,
        fields: {
          hub: { type: "string", required: true },
          vault: { type: "string", required: true },
          path: { type: "string", required: true },
        },
      },
      needs: { type: "integer", since: 1 },
    },
  },
  {
    type: "parachute/theme",
    description: "Visual appearance settings for Parachute.",
    legacy: ["parachute-theme"],
    blob: { name: "theme", keys: "all", slug: false },
    audience: "builder",
    cls: "builder",
    openTopLevel: true,
    body: "Plain summary of the theme.",
    fields: THEME_FIELDS,
  },
  {
    type: "parachute/frame",
    description: "Custom Parachute shell frame source.",
    legacy: ["parachute-frame"],
    blob: { name: "frame", keys: "all", slug: false },
    audience: "builder",
    cls: "builder",
    openTopLevel: true,
    body: "Frame source code.",
    fields: {
      based_on: { type: "string", since: 1 },
    },
  },
  {
    type: "parachute/view",
    description: "A saved query and layout over records in this vault.",
    legacy: ["parachute-view"],
    blob: { name: "view", keys: "all", slug: false },
    audience: "builder",
    cls: "open",
    openTopLevel: true,
    body: "Description of what the view is for.",
    fields: {
      name: { type: "string", since: 1 },
      for: { type: "string", since: 1 },
      layout: { type: "string", enum: ["list", "table", "board", "calendar", "gallery"], default: "list", since: 1 },
      where: {
        type: "object",
        many: true,
        since: 1,
        fields: {
          field: { type: "string", required: true },
          op: { type: "string", required: true },
          value: { type: "json" },
        },
      },
      search: { type: "string", since: 1 },
      sort: {
        type: "object",
        since: 1,
        fields: {
          by: { type: "string", required: true },
          dir: { type: "string", enum: ["asc", "desc"] },
        },
      },
      group: { type: "string", since: 1 },
      date_field: { type: "string", since: 1 },
    },
  },
  {
    type: "parachute/skill",
    description: "Owner instructions that connected AIs follow when a task matches.",
    legacy: [],
    blob: null,
    audience: "builder",
    cls: "admin",
    openTopLevel: true,
    body: "Markdown instructions for connected AIs.",
    fields: {
      // what clients list and match a task against; a skill without one isn't listed (T-476), and a skill's
      // supporting file (`Skills/brand/voice` under `Skills/brand`) has none, so it isn't required
      description: { type: "string", since: 1 },
      name: { type: "string", since: 1 },
    },
  },
  {
    type: "parachute/settings",
    description: "Personal Parachute shell settings (singleton).",
    legacy: ["parachute-settings"],
    blob: {
      name: "parachute",
      keys: "all",
      slug: false,
      rename: { notNew: "not_new", hiddenVaults: "hidden_vaults" },
      drop: ["bar", "start", "app"],
    },
    audience: "plumbing",
    cls: "shell",
    singleton: true,
    openTopLevel: true,
    body: "Plain summary of Parachute settings.",
    fields: {
      hubs: {
        type: "object",
        many: true,
        key: ["hub"],
        since: 1,
        fields: {
          hub: { type: "string", required: true },
          name: { type: "string" },
        },
      },
      // the setup in use; `bundle` is the same, from app builds before T-734, kept so their writes aren't refused
      setup: { type: "string", since: 1 },
      bundle: { type: "string", since: 1 },
      services: {
        type: "object",
        many: true,
        key: ["name"],
        since: 1,
        fields: {
          name: { type: "string", required: true },
          kind: { type: "string", required: true },
          url: { type: "string", required: true },
        },
      },
      not_new: {
        type: "object",
        many: true,
        since: 1,
        fields: {
          hub: { type: "string" },
          vault: { type: "string", required: true },
          applet: { type: "string", required: true },
        },
      },
      // A list either way: the spec (§4.3) writes vault names, the app's vaultPick.ts writes {hub, vault}. Records of
      // both shapes exist, and holding a person's settings over which one it is would lose them their app's state.
      hidden_vaults: { type: "json", since: 1 },
    },
  },
  {
    type: "parachute/applet-settings",
    description: "Settings stored by an individual applet.",
    legacy: [],
    blob: null,
    audience: "plumbing",
    cls: "shell",
    openTopLevel: true,
    body: "Plain summary of the applet's settings.",
    fields: {
      applet: { type: "string", required: true, since: 1 },
    },
  },
  {
    type: "parachute/pointer",
    description: "Reference to an applet or component in another vault or hub.",
    legacy: ["parachute-pointer"],
    blob: { name: "pointer", keys: POINTER_BLOB_KEYS, slug: true },
    audience: "plumbing",
    cls: "shell",
    openTopLevel: true,
    body: "",
    fields: {
      hub: { type: "string", since: 1 },
      vault: { type: "string", since: 1 },
      record: { type: "string", since: 1 },
      kind: { type: "string", enum: ["applet", "component"], since: 1 },
      slug: { type: "string", since: 1 },
      name: { type: "string", since: 1 },
      code: { type: "string", since: 1 },
    },
  },
  {
    type: "parachute/receipt",
    description: "Record of an installed starter pack or kit.",
    legacy: ["parachute-receipt"],
    blob: { name: "receipt", keys: "all", slug: true },
    audience: "plumbing",
    cls: "shell",
    openTopLevel: true,
    body: "",
    fields: {
      contract: { type: "integer", since: 1 },
      slug: { type: "string", since: 1 },
      name: { type: "string", since: 1 },
      source: { type: "string", since: 1 },
      version: { type: "integer", since: 1 },
      made: {
        type: "object",
        since: 1,
        fields: {
          types: { type: "object", open: true },
          records: { type: "json", many: true },
        },
      },
      skipped: { type: "string", many: true, since: 1 },
    },
  },
  {
    type: "parachute/approval",
    description: "Signed approval for an applet's code and asks.",
    legacy: ["parachute-approval"],
    blob: { name: "approval", event: true },
    audience: "plumbing",
    cls: "trust",
    pinned: { prefix: "Parachute/Approvals/" },
    openTopLevel: false,
    body: "One-line summary.",
    fields: {
      subject: { type: "string", required: true, unique: true, since: 1 },
      event: { type: "json", required: true, since: 1 },
    },
  },
  {
    type: "parachute/keys",
    description: "Signed approval key list (singleton).",
    legacy: ["parachute-keys"],
    blob: { name: "keys", event: true },
    audience: "plumbing",
    cls: "trust",
    singleton: true,
    pinned: { exact: "Parachute/Keys" },
    openTopLevel: false,
    body: "",
    fields: {
      event: { type: "json", required: true, since: 1 },
    },
  },
  {
    type: "parachute/allowed",
    description: "Carried Allow record for an approved applet.",
    legacy: ["parachute-allowed"],
    blob: { name: "allowed", keys: ALLOWED_BLOB_KEYS, slug: false, joinedSubject: true },
    audience: "plumbing",
    cls: "trust",
    pinned: { prefix: "Parachute/Allowed/" },
    openTopLevel: false,
    body: "Generated summary that must match the fields.",
    fields: {
      subject: { type: "string", required: true, unique: true, since: 1 },
      v: { type: "integer", since: 1 },
      allowed: { type: "boolean", since: 1 },
      code: { type: "string", since: 1 },
      src: { type: "string", since: 1 },
      asks: { type: "string", since: 1 },
      runs: { type: "string", enum: ["sealed", "approved-code"], since: 1 },
      from: { type: "string", enum: ["card"], since: 1 },
      at: { type: "date", since: 1 },
      expires: { type: "date", since: 1 },
      face: { type: "string", many: true, since: 1 },
      others: { type: "string", many: true, since: 1 },
      held: { type: "string", many: true, since: 1 },
    },
  },
  {
    type: "parachute/held",
    description: "A record that claimed a built-in type but did not match its schema; kept whole until repaired.",
    legacy: [],
    blob: null,
    audience: "plumbing",
    cls: "shell",
    openTopLevel: true,
    body: "Original body preserved as-is.",
    fields: {
      was: { type: "string", required: true, since: 1 },
      why: { type: "string", required: true, since: 1 },
    },
  },
  {
    type: "parachute/notification",
    description:
      "Something to tell one person: shown in their Parachute and sent to their devices. Others in a shared vault can read it. Write it in the person's own vault unless it is about a shared one.",
    legacy: [],
    blob: null,
    audience: "builder",
    // open, not builder: a script key held to this type may create notifications for its own person
    cls: "open",
    sealed: ["read_at"],
    expires: true,
    embed: false,
    openTopLevel: false,
    body: "What to tell the person, in a few plain lines.",
    // Limits beyond the type (title 80, group 64, dates) are notifications.ts's.
    fields: {
      title: { type: "string", required: true, since: 16, description: "One line, at most 80 characters." },
      target: { type: "reference", since: 16, description: "The record a tap opens; absent opens the inbox." },
      priority: { type: "string", enum: ["low", "normal", "high"], default: "normal", since: 16 },
      group: { type: "string", since: 16, description: "Notifications in one group replace each other on a device; at most 64 characters." },
      deliver_at: { type: "date", since: 16, description: "When to deliver; absent is now; at most 366 days ahead." },
      expires_at: {
        type: "date",
        since: 16,
        description: "When it is deleted; absent is 30 days after delivery; at most 90 days after delivery.",
      },
      read_at: { type: "date", since: 16, description: "Set when the person has seen it; only they may set it." },
      for: { type: "string", since: 16, description: "The person it is for. Written by the engine from the caller's sign-in; never sent by a caller." },
    },
  },
];

const BY_TYPE = new Map<string, BuiltinDef>(BUILTINS.map((b) => [b.type, b]));
const BY_LEGACY = new Map<string, BuiltinDef>(BUILTINS.flatMap((b) => b.legacy.map((n) => [n, b] as const)));
const PLAIN = new Set(["applet", "component"]);

/** Old plain platform words that are NOT auto-translated on input (§5.1). */
export const OLD_PLAIN_PLATFORM_NAMES: Readonly<Record<string, BuiltinType>> = {
  applet: "parachute/applet",
  component: "parachute/component",
  view: "parachute/view",
  skill: "parachute/skill",
};

/** All legacy names → their built-in type, for preserving reach of existing scopes, grants, and `private_tags` (§2.4). */
export const LEGACY_SCOPE_ALIASES: Readonly<Record<string, BuiltinType>> = {
  ...OLD_PLAIN_PLATFORM_NAMES,
  "parachute-setup": "parachute/setup",
  "parachute/bundle": "parachute/setup",
  "parachute-bundle": "parachute/setup",
  "parachute-app": "parachute/setup",
  "parachute-theme": "parachute/theme",
  "parachute-frame": "parachute/frame",
  "parachute-view": "parachute/view",
  "parachute-settings": "parachute/settings",
  "parachute-pointer": "parachute/pointer",
  "parachute-receipt": "parachute/receipt",
  "parachute-approval": "parachute/approval",
  "parachute-keys": "parachute/keys",
  "parachute-allowed": "parachute/allowed",
};

/**
 * Built-in types renamed after schema 34 shipped, old name → new (T-734: a bundle is a setup). Unlike the pre-v34 names
 * these were real type names in a vault: `ensureBuiltinTypes` moves a vault's records off the old one on open, and
 * import translates an export that still names it. Input through the doors translates it as a legacy name.
 */
export const RENAMED_BUILTINS: Readonly<Record<string, BuiltinType>> = { "parachute/bundle": "parachute/setup" };

/** The name a built-in has now: `parachute/bundle` → `parachute/setup`; any other name as it is. */
export const renamedBuiltin = (name: string): string =>
  Object.prototype.hasOwnProperty.call(RENAMED_BUILTINS, name) ? RENAMED_BUILTINS[name]! : name;

/** Exact check against the 16 built-in types (look-alikes are ordinary user types with no power: §5.1). */
export const isBuiltinType = (name: unknown): name is BuiltinType =>
  typeof name === "string" && BY_TYPE.has(name);

/** Alias of `isBuiltinType` for callers reading type names. */
export const isBuiltinTypeName = isBuiltinType;

/** Lookup map of every built-in `parachute/*` type definition by canonical name. */
export const BUILTIN_TYPES: Readonly<Record<string, BuiltinDef>> = Object.fromEntries(
  BUILTINS.map((b) => [b.type, b]),
);

export const builtinOf = (type: string): BuiltinDef | null => BY_TYPE.get(type) ?? null;

/** The built-in an old `parachute-*` or plain legacy name became, or null. */
export const typeOfLegacy = (name: string): BuiltinType | null => BY_LEGACY.get(name)?.type ?? null;

/** The first legacy name for a built-in, or null. */
export const legacyOf = (type: string): string | null => BY_TYPE.get(type)?.legacy[0] ?? null;

/** True for old `parachute-…` names (always the platform's: translated and warned through 0.9.x, §5.1). */
export const isLegacyParachuteName = (name: string): boolean => BY_LEGACY.has(name) && !PLAIN.has(name);

/** True for old plain words (`applet`, `component`, `view`, `skill`) whose input check depends on whether the vault has its own. */
export const isOldPlainPlatformName = (name: string): boolean => Object.prototype.hasOwnProperty.call(OLD_PLAIN_PLATFORM_NAMES, name);

/** Exact ASCII `parachute/` prefix. */
export const inParachuteNamespace = (name: unknown): boolean => typeof name === "string" && name.startsWith("parachute/");

/**
 * §5.1: Any name whose lowercase NFKC form starts with `parachute` is reserved for the engine (type or tag).
 * Only the 16 exact registry names exist in that namespace; nobody else may create one.
 */
export function isReservedParachuteName(name: string): boolean {
  const clean = stripTagHash(name).normalize("NFKC").toLowerCase();
  return clean.startsWith("parachute");
}

/** Built-in type names matching a root/prefix query (`parachute` covers all 16 `parachute/*`). */
export function expandParachuteRoot(name: string): BuiltinType[] {
  const clean = stripTagHash(name);
  if (clean === "parachute") return BUILTINS.map((b) => b.type);
  if (isBuiltinType(clean)) return [clean];
  return [];
}

/** Whether a built-in type may be named in a new scope or grant (§2.4: exact name only, never root `parachute`, never `shell` or `trust`). */
export function scopeableBuiltinProblem(rawName: string): string | null {
  const name = stripTagHash(rawName);
  const nfkc = name.normalize("NFKC").toLowerCase();
  if (nfkc === "parachute") {
    return `A scope or grant cannot name the root "parachute" (that would cover every built-in type). Name an exact open, builder or admin built-in type such as "parachute/applet" or "parachute/view".`;
  }
  const b = builtinOf(name) ?? (isLegacyParachuteName(name) ? builtinOf(typeOfLegacy(name)!) : null);
  if (b && (b.cls === "shell" || b.cls === "trust")) {
    return `A scope or grant cannot name "${b.type}" (${b.cls} built-in type). Only open, builder, or admin built-in types may be named in a scope or grant.`;
  }
  if (isReservedParachuteName(name) && !isBuiltinType(name) && !isLegacyParachuteName(name)) {
    return `"${name}" is in the reserved parachute namespace and is not a built-in type.`;
  }
  return null;
}

/** Check whether a record path matches a trust type's pinned location (case-insensitive, matching notes.path COLLATE NOCASE). */
export function pathMatchesPinned(
  pinned: { exact: string } | { prefix: string },
  path: string | null | undefined,
): boolean {
  const norm = normalizePath(path);
  if (!norm) return false;
  const lower = norm.toLowerCase();
  if ("exact" in pinned) return lower === pinned.exact.toLowerCase();
  const pref = pinned.prefix.toLowerCase();
  return lower.startsWith(pref) && norm.length > pinned.prefix.length;
}

/** If `path` is inside one of the three pinned trust locations, return that trust BuiltinType; else null. */
export function pinnedTrustTypeForPath(path: string | null | undefined): BuiltinType | null {
  for (const b of BUILTINS) {
    if (b.pinned && pathMatchesPinned(b.pinned, path)) return b.type;
  }
  return null;
}

/** Check if a path is an applet-settings path (`Parachute/Settings/<Name>` or legacy `Settings/<Name>`). */
export function appletSlugFromSettingsPath(path: string | null | undefined): string | null {
  const norm = normalizePath(path);
  if (!norm) return null;
  const lower = norm.toLowerCase();
  for (const prefix of ["parachute/settings/", "settings/"]) {
    if (lower.startsWith(prefix) && norm.length > prefix.length) {
      const rest = norm.slice(prefix.length);
      if (!rest.includes("/") && rest.trim().length > 0) return rest.trim();
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Built-in type lock error (§5.4)
// ---------------------------------------------------------------------------

/**
 * Refused: attempt to delete, rename, merge, reparent, demote, subtype, or alter a built-in `parachute/*` type
 * definition. Absolute at beta: `force: true` is ignored and never mentioned in the message (§5.4).
 */
export class BuiltinTypeLockedError extends Error {
  readonly code = "BUILTIN_TYPE_LOCKED" as const;
  readonly error_type = "builtin_type_locked" as const;
  readonly status = 403 as const;

  constructor(readonly typeName: string, detail?: string) {
    super(
      detail ??
        `[builtin_type_locked] "${typeName}" is one of Parachute's own types: it can't be deleted, renamed or merged, and its records hold how this person's Parachute is set up. Leave it and its records alone. Nothing here needs fixing.`,
    );
    this.name = "BuiltinTypeLockedError";
  }
}

/**
 * Refused: attempt to create, update, delete, or re-type a built-in record without the right write class,
 * or violating a trust/singleton/pinned-path shape rule (§6.2).
 */
export class BuiltinRecordError extends Error {
  readonly code: string;
  readonly error_type: string;
  readonly status: 400 | 403 | 409 | 422 | 429;
  readonly field?: string;
  readonly hint?: string;

  constructor(
    message: string,
    opts: {
      code?: string;
      error_type: string;
      status: 400 | 403 | 409 | 422 | 429;
      field?: string;
      hint?: string;
    },
  ) {
    super(message);
    this.name = "BuiltinRecordError";
    this.code = opts.code ?? opts.error_type.toUpperCase();
    this.error_type = opts.error_type;
    this.status = opts.status;
    this.field = opts.field;
    this.hint = opts.hint;
  }
}

// ---------------------------------------------------------------------------
// Canonical equality + pure reshape() / unshape() (§8.2)
// ---------------------------------------------------------------------------

const plain = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);
const strs = (x: unknown): string[] => (Array.isArray(x) ? x.filter((t): t is string => typeof t === "string") : []);

/** Key-order-free canonical JSON for lossless value equality checks. */
export const canonicalJson = (x: unknown): string =>
  Array.isArray(x)
    ? `[${x.map(canonicalJson).join(",")}]`
    : plain(x)
      ? `{${Object.keys(x)
          .sort()
          .map((k) => `${JSON.stringify(k)}:${canonicalJson(x[k])}`)
          .join(",")}}`
      : JSON.stringify(x ?? null);

export const sameJsonValue = (a: unknown, b: unknown): boolean => canonicalJson(a) === canonicalJson(b);

export type ShapedRecord = { types: string[]; tags: string[]; fields: Record<string, unknown> };

export interface ReshapeInput {
  types?: unknown;
  tags?: unknown;
  fields?: unknown;
  path?: string | null;
  extension?: string | null;
}

export interface ReshapeOpts {
  /** Whether the vault's pre-v34 `view` type had core's view-pack fields (`kind`, `query`, `lane_by`, `date_field`). */
  isCoreViewPack?: boolean;
  /** Whether a record carrying `skill` (or a subtype in `skillSubtypes`) should be reshaped to `parachute/skill`. */
  migrateSkills?: boolean;
  /** Lower-cased names of pre-v34 types that were subtypes of `skill` (excluding `skill` itself). */
  skillSubtypes?: ReadonlySet<string>;
  /** Whether an untyped record at `Parachute/Settings/<Name>` / `Settings/<Name>` should become `parachute/applet-settings`. */
  migrateAppletSettingsByPath?: boolean;
}

/** The built-in a record in the new shape carries (`parachute/held` included). */
export function typedOf(types: readonly string[]): BuiltinDef | null {
  for (const t of types) {
    const b = BY_TYPE.get(t);
    if (b) return b;
  }
  return null;
}

/** All `parachute/*` built-in types in a list. */
export function builtinsIn(names: readonly string[]): BuiltinDef[] {
  const out: BuiltinDef[] = [];
  const seen = new Set<string>();
  for (const n of names) {
    const b = BY_TYPE.get(n);
    if (b && !seen.has(b.type)) {
      seen.add(b.type);
      out.push(b);
    }
  }
  return out;
}

const CODE_EXTENSIONS = new Set(["tsx", "jsx", "html"]);

function legacyOfRecord(
  names: readonly string[],
  fields: Record<string, unknown>,
  extension?: string | null,
): BuiltinDef | null {
  for (const n of names) {
    const b = BY_LEGACY.get(n);
    if (!b) continue;
    if (!PLAIN.has(n)) return b;
    if (n === "applet") {
      // §8.1: a record tagged `applet` with a code extension and `fields.applet` (or with `fields.applet` when extension omitted, matching App Phase 1)
      const extOk = extension == null || CODE_EXTENSIONS.has(String(extension).toLowerCase());
      if (extOk && b.blob && plain(fields[b.blob.name])) return b;
      continue;
    }
    if (b.blob && plain(fields[b.blob.name])) return b;
  }
  return null;
}

const subjectOfEvent = (ev: unknown): string | undefined => {
  const tags = plain(ev) && Array.isArray(ev.tags) ? ev.tags : [];
  const d = tags.find((t): t is string[] => Array.isArray(t) && t[0] === "d" && typeof t[1] === "string");
  return d ? d[1] : undefined;
};

function blobOf(
  b: BuiltinDef,
  fields: Record<string, unknown>,
): { blob: Record<string, unknown> | null; key: string; rest: Record<string, unknown> } {
  if (!b.blob) return { blob: null, key: "", rest: fields };
  const names = [b.blob.name, ...("older" in b.blob ? (b.blob.older ?? []) : [])];
  const found = names.find((n) => plain(fields[n]));
  if (!found) return { blob: null, key: "", rest: fields };
  const { [found]: blob, ...rest } = fields;
  return { blob: blob as Record<string, unknown>, key: found, rest };
}

const SUBJECT_PARTS = ["hub", "vault", "record", "applet"] as const;

const joinSubject = (v: unknown): unknown => {
  if (!plain(v) || Object.keys(v).length !== SUBJECT_PARTS.length) return v;
  const parts = SUBJECT_PARTS.map((k) => v[k]);
  return parts.every((x) => typeof x === "string" && x !== "" && !x.includes("|")) ? parts.join("|") : v;
};

const splitSubject = (v: unknown): unknown => {
  if (typeof v !== "string") return v;
  const parts = v.split("|");
  return parts.length === SUBJECT_PARTS.length && parts.every(Boolean)
    ? Object.fromEntries(SUBJECT_PARTS.map((k, i) => [k, parts[i]]))
    : v;
};

type KeyedBlob = Exclude<BlobSpec, { event: true }>;
const fieldOf = (spec: KeyedBlob, k: string) => (spec.slug && k === "id" ? "slug" : spec.rename?.[k] ?? k);
const keyOf = (spec: KeyedBlob, f: string) =>
  spec.slug && f === "slug" ? "id" : Object.entries(spec.rename ?? {}).find(([, to]) => to === f)?.[0] ?? f;

function flatOf(b: BuiltinDef, blob: Record<string, unknown>): Record<string, unknown> {
  const spec = b.blob!;
  if ("event" in spec) {
    return b.type === "parachute/approval"
      ? { ...(subjectOfEvent(blob) !== undefined ? { subject: subjectOfEvent(blob) } : {}), event: blob }
      : { event: blob };
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(blob)) {
    if (spec.drop?.includes(k)) continue;
    out[fieldOf(spec, k)] = spec.joinedSubject && k === "subject" ? joinSubject(v) : v;
  }
  return out;
}

/** Translate core's starter-ontology `view` pack fields (`kind`, `query`, `lane_by`, `date_field`) into `parachute/view` (§4.3). */
function reshapeCoreViewFields(fields: Record<string, unknown>): { ok: true; fields: Record<string, unknown> } | { ok: false; why: string } {
  const out: Record<string, unknown> = { ...fields };
  if ("kind" in out) {
    if ("layout" in out && !sameJsonValue(out.layout, out.kind)) {
      return { ok: false, why: "view.kind and layout differ" };
    }
    out.layout = out.kind;
    delete out.kind;
  }
  if ("lane_by" in out) {
    if ("group" in out && !sameJsonValue(out.group, out.lane_by)) {
      return { ok: false, why: "view.lane_by and group differ" };
    }
    out.group = out.lane_by;
    delete out.lane_by;
  }
  if ("query" in out) {
    const rawQuery = out.query;
    delete out.query;
    if (typeof rawQuery === "string" && rawQuery.trim() !== "") {
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawQuery);
      } catch {
        return { ok: false, why: "view.query is not valid JSON" };
      }
      if (!plain(parsed)) return { ok: false, why: "view.query must be a JSON object" };
      if (typeof parsed.search === "string" && out.search === undefined) out.search = parsed.search;
      if (typeof parsed.type === "string" && out.for === undefined) out.for = parsed.type;
      if (typeof parsed.order_by === "string" && out.sort === undefined) {
        const dir = parsed.sort === "asc" || parsed.sort === "desc" ? parsed.sort : "desc";
        out.sort = { by: parsed.order_by, dir };
      }
      const where: { field: string; op: string; value: unknown }[] = Array.isArray(out.where) ? [...(out.where as any[])] : [];
      if (parsed.tag !== undefined) {
        where.push({ field: "tag", op: "eq", value: parsed.tag });
      }
      if (parsed.exclude_tags !== undefined) {
        where.push({ field: "tag", op: "not_in", value: parsed.exclude_tags });
      }
      if (plain(parsed.metadata)) {
        for (const [k, v] of Object.entries(parsed.metadata)) {
          where.push({ field: k, op: "eq", value: v });
        }
      }
      if (where.length > 0 && out.where === undefined) out.where = where;
    } else if (rawQuery !== undefined && rawQuery !== null && rawQuery !== "") {
      return { ok: false, why: "view.query must be a JSON string" };
    }
  }
  return { ok: true, fields: out };
}

/**
 * The fields of a record set aside as `parachute/held`: every field it had, plus `was` and `why`. A record that
 * already had its own `was` or `why` (a person's own field, or an applet's) keeps those values under `before_held`
 * (`before_held_2`, … if that is taken), so holding a record never loses a value.
 */
export function heldFields(fields: Record<string, unknown>, was: string, why: string): Record<string, unknown> {
  const out: Record<string, unknown> = { ...fields };
  const own: Record<string, unknown> = {};
  if ("was" in fields && !sameJsonValue(fields.was, was)) own.was = fields.was;
  if ("why" in fields && !sameJsonValue(fields.why, why)) own.why = fields.why;
  if (Object.keys(own).length > 0) {
    let key = "before_held";
    for (let i = 2; key in out; i++) key = `before_held_${i}`;
    out[key] = own;
  }
  out.was = was;
  out.why = why;
  return out;
}

/**
 * Pure old-shape → schema-34 reshape (§8.2).
 * Used by: `migrateToV34`, version restore, and format 1/2 import.
 *
 * Guarantees:
 * - Moves values untouched (never re-parsed, trimmed, or re-ordered).
 * - Idempotent: calling `reshape(reshape(r))` returns the same shape.
 * - Matches App Phase 1 (`src/vault/builtins.ts`) 100% identically for the 15 built-ins it knows; a notification has no blob.
 * - A record whose blob and top level disagree on a key becomes `parachute/held` whole with `was` + `why`.
 */
export function reshape(r: ReshapeInput, opts: ReshapeOpts = {}): ShapedRecord {
  const types = strs(r.types);
  const tags = strs(r.tags);
  const fields = plain(r.fields) ? r.fields : {};

  // 1. Already typed as a built-in (including parachute/held)?
  const typed = typedOf(types);

  // 2. Old skill or skill subtype (when requested by migration / format 1-2 import)
  if (!typed && opts.migrateSkills) {
    const allNames = [...types, ...tags];
    const hasPlainSkill = allNames.some((n) => n.toLowerCase() === "skill");
    const hasSkillSub = !!opts.skillSubtypes && allNames.some((n) => opts.skillSubtypes!.has(n.toLowerCase()));
    if (hasPlainSkill || hasSkillSub) {
      const outTypes = ["parachute/skill", ...types.filter((n) => n.toLowerCase() !== "skill" && n !== "parachute/skill")];
      const outTags = tags.filter((n) => n.toLowerCase() !== "skill" && n !== "parachute/skill");
      return { types: [...new Set(outTypes)], tags: outTags, fields: { ...fields } };
    }
  }

  // 3. Standard built-in via typedOf or legacyOfRecord (matches App Phase 1 identically)
  const b = typed ?? legacyOfRecord([...tags, ...types], fields, r.extension);
  if (b) {
    const ownNames = new Set<string>([...b.legacy, b.type]);
    const others = (names: string[]) => names.filter((n) => !ownNames.has(n));
    const outTypes = [b.type, ...others(types)];
    const outTags = others(tags);
    if (b.type === "parachute/held") return { types: [...new Set(outTypes)], tags: outTags, fields: { ...fields } };
    const { blob, key, rest } = blobOf(b, fields);
    if (!blob) return { types: [...new Set(outTypes)], tags: outTags, fields: { ...fields } };
    const flat = flatOf(b, blob);
    const clash = Object.keys(flat).find((k) => k in rest && !sameJsonValue(rest[k], flat[k]));
    if (clash) {
      return {
        types: ["parachute/held", ...others(types)],
        tags: outTags,
        fields: heldFields(fields, b.type, `${key}.${clash} and the top-level ${clash} differ`),
      };
    }
    return { types: [...new Set(outTypes)], tags: outTags, fields: { ...rest, ...flat } };
  }

  // 4. Core starter-ontology `view` pack record (when `view` carries the pack's fields)
  if (opts.isCoreViewPack) {
    const hasView = types.includes("view") || tags.includes("view");
    if (hasView) {
      const outTypes = ["parachute/view", ...types.filter((n) => n !== "view" && n !== "parachute/view")];
      const outTags = tags.filter((n) => n !== "view" && n !== "parachute/view");
      const conv = reshapeCoreViewFields(fields);
      if (!conv.ok) {
        return {
          types: ["parachute/held", ...types.filter((n) => n !== "view")],
          tags: outTags,
          fields: heldFields(fields, "parachute/view", conv.why),
        };
      }
      return { types: [...new Set(outTypes)], tags: outTags, fields: conv.fields };
    }
  }

  // 5. Path-only applet settings (`Parachute/Settings/<Name>` or `Settings/<Name>`)
  if (opts.migrateAppletSettingsByPath && r.path) {
    const slug = appletSlugFromSettingsPath(r.path);
    if (slug && types.length === 0 && tags.length === 0) {
      const nextFields = typeof fields.applet === "string" && fields.applet.trim() !== ""
        ? { ...fields }
        : { ...fields, applet: slug };
      return { types: ["parachute/applet-settings"], tags: [], fields: nextFields };
    }
  }

  return { types: [...types], tags: [...tags], fields: { ...fields } };
}

/**
 * Inverse of `reshape` for the fields each built-in declares (matches App Phase 1 `src/vault/builtins.ts` identically).
 */
export function unshape(r: ReshapeInput): ShapedRecord {
  const types = strs(r.types);
  const tags = strs(r.tags);
  const fields = plain(r.fields) ? r.fields : {};
  const b = typedOf(types);
  if (!b || b.type === "parachute/held") return { types: [...types], tags: [...tags], fields: { ...fields } };
  const name = b.legacy[0];
  const outTags = name && !tags.includes(name) ? [...tags, name] : [...tags];
  if (!b.blob) return { types: [...types], tags: outTags, fields: { ...fields } };
  const spec = b.blob;
  if ("event" in spec) {
    const { event, subject: _s, ...rest } = fields;
    return {
      types: [...types],
      tags: outTags,
      fields: event === undefined ? { ...rest } : { ...rest, [spec.name]: event },
    };
  }
  const blob: Record<string, unknown> = {};
  const rest: Record<string, unknown> = {};
  const inBlob = (k: string) => spec.keys === "all" || (spec.keys as readonly string[]).includes(keyOf(spec, k));
  for (const [k, v] of Object.entries(fields)) {
    if (spec.slug && k === "id") {
      if (spec.keys !== "all") rest[k] = v;
      continue;
    }
    const key = keyOf(spec, k);
    if (spec.drop?.includes(k) || (key === k && Object.keys(spec.rename ?? {}).includes(k))) {
      if (spec.keys !== "all") rest[k] = v;
      continue;
    }
    if (inBlob(k)) blob[key] = spec.joinedSubject && key === "subject" ? splitSubject(v) : v;
    else rest[k] = v;
  }
  return { types: [...types], tags: outTags, fields: { ...rest, [spec.name]: blob } };
}

// ---------------------------------------------------------------------------
// Strict schema validation for structured fields & built-in records (§2.5, §4.3)
// ---------------------------------------------------------------------------

export interface StructuredViolation {
  path: string;
  message: string;
  reason: "missing_required" | "type_mismatch" | "enum_mismatch" | "unknown_key" | "needs_too_low";
}

export interface BuiltinValidationResult {
  violations: StructuredViolation[];
  warnings: { field: string; code: "near_name" | "newer_needs"; message: string; nearest?: string }[];
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;

function isMany(spec: StructuredFieldSpec): boolean {
  return spec.many === true || spec.cardinality === "many";
}

function validateValueAtPath(
  spec: StructuredFieldSpec,
  value: unknown,
  path: string,
  opts: { allowUnknownObjectKeys?: boolean; defaultOpenObject?: boolean },
  violations: StructuredViolation[],
  depth = 0,
): void {
  if (value === undefined || value === null) return;
  if (isMany(spec)) {
    if (!Array.isArray(value)) {
      violations.push({ path, reason: "type_mismatch", message: `${path}: expected an array` });
      return;
    }
    const elemSpec: StructuredFieldSpec = { ...spec, many: undefined, cardinality: undefined };
    for (let i = 0; i < value.length; i++) {
      validateValueAtPath(elemSpec, value[i], `${path}[${i}]`, opts, violations, depth);
    }
    return;
  }

  switch (spec.type) {
    case "json":
      return; // any JSON value
    case "string":
    case "reference":
      if (typeof value !== "string") {
        violations.push({ path, reason: "type_mismatch", message: `${path}: expected a string` });
        return;
      }
      if (spec.enum && !spec.enum.includes(value)) {
        violations.push({
          path,
          reason: "enum_mismatch",
          message: `${path}: expected one of ${spec.enum.join(", ")}`,
        });
      }
      return;
    case "number":
      if (typeof value !== "number" || !Number.isFinite(value)) {
        violations.push({ path, reason: "type_mismatch", message: `${path}: expected a number` });
      }
      return;
    case "integer":
      if (typeof value !== "number" || !Number.isInteger(value)) {
        violations.push({ path, reason: "type_mismatch", message: `${path}: expected an integer` });
      }
      return;
    case "boolean":
      if (typeof value !== "boolean") {
        violations.push({ path, reason: "type_mismatch", message: `${path}: expected a boolean` });
      }
      return;
    case "date":
      if (typeof value !== "string" || !ISO_DATE_RE.test(value) || Number.isNaN(Date.parse(value))) {
        violations.push({ path, reason: "type_mismatch", message: `${path}: expected an ISO date string` });
      }
      return;
    case "object": {
      if (!plain(value)) {
        violations.push({ path, reason: "type_mismatch", message: `${path}: expected an object` });
        return;
      }
      if (!spec.fields) return;
      const isOpen = spec.open ?? opts.defaultOpenObject ?? false;
      for (const [k, subSpec] of Object.entries(spec.fields)) {
        const v = value[k];
        if (subSpec.required && (v === undefined || v === null)) {
          violations.push({
            path: `${path}.${k}`,
            reason: "missing_required",
            message: `${path}.${k}: required field is missing`,
          });
          continue;
        }
        if (v !== undefined && v !== null) {
          validateValueAtPath(subSpec, v, `${path}.${k}`, opts, violations, depth + 1);
        }
      }
      if (!isOpen && !opts.allowUnknownObjectKeys) {
        for (const k of Object.keys(value)) {
          if (!(k in spec.fields)) {
            violations.push({
              path: `${path}.${k}`,
              reason: "unknown_key",
              message: `${path}.${k}: unknown key on declared object`,
            });
          }
        }
      }
      return;
    }
  }
}

/** Validate a structured field value against a `StructuredFieldSpec` (for both user types and built-ins). */
export function validateStructuredFieldValue(
  spec: StructuredFieldSpec,
  value: unknown,
  fieldPath: string,
  opts: { allowUnknownObjectKeys?: boolean; defaultOpenObject?: boolean } = {},
): StructuredViolation[] {
  const violations: StructuredViolation[] = [];
  validateValueAtPath(spec, value, fieldPath, opts, violations, 0);
  return violations;
}

/**
 * Validate a record carrying a built-in `parachute/*` type against its registry definition (§2.5, §4.3, §6.2).
 * - Built-in declared fields are always strict.
 * - Unknown top-level fields: refused on trust types; kept + near-name warned on other built-ins.
 * - `gate` fields require `needs >= field.since` (omitted `needs` counts as level 1).
 * - Records with `needs > ENGINE_APP_LEVEL`: known fields checked, unknown keys inside declared objects kept with a warning.
 */
export function validateBuiltinRecord(
  builtin: BuiltinDef,
  fields: Record<string, unknown>,
  opts: {
    userDeclaredFields?: Readonly<Record<string, StructuredFieldSpec>>;
    content?: string;
    isSkillSubfile?: boolean;
  } = {},
): BuiltinValidationResult {
  const violations: StructuredViolation[] = [];
  const warnings: BuiltinValidationResult["warnings"] = [];

  const needsVal = fields.needs;
  const recordNeeds = typeof needsVal === "number" && Number.isInteger(needsVal) ? needsVal : 1;
  const newerThanEngine = typeof needsVal === "number" && Number.isInteger(needsVal) && needsVal > ENGINE_APP_LEVEL;

  if (newerThanEngine) {
    warnings.push({
      field: "needs",
      code: "newer_needs",
      message: `This ${builtin.type} record declares needs=${needsVal}, above this engine's level (${ENGINE_APP_LEVEL}); known fields were checked and unknown fields were kept.`,
    });
  }

  // Check if a skill record is a pasted SKILL.md (frontmatter carries description:) or a supporting sub-file
  const pastedSkillDescription =
    builtin.type === "parachute/skill" &&
    typeof opts.content === "string" &&
    /^---\r?\n[\s\S]*?^description:/m.test(opts.content);

  // Check all declared registry fields (strict)
  for (const [k, spec] of Object.entries(builtin.fields)) {
    const val = fields[k];
    if (val === undefined || val === null) {
      if (spec.required) {
        if (builtin.type === "parachute/skill" && k === "description" && (pastedSkillDescription || opts.isSkillSubfile)) {
          continue;
        }
        violations.push({
          path: k,
          reason: "missing_required",
          message: `${k}: required field is missing on ${builtin.type}`,
        });
      }
      continue;
    }

    // `gate` floor check (§2.5)
    if (spec.gate && spec.since && recordNeeds < spec.since) {
      violations.push({
        path: k,
        reason: "needs_too_low",
        message: `${k}: requires needs >= ${spec.since} (got ${needsVal === undefined ? "unset (1)" : String(needsVal)}). Set fields.needs to at least ${spec.since}.`,
      });
    }

    validateValueAtPath(
      spec,
      val,
      k,
      { allowUnknownObjectKeys: newerThanEngine, defaultOpenObject: false },
      violations,
      0,
    );
  }

  // Check top-level unknown fields
  const knownTop = new Set([
    ...Object.keys(builtin.fields),
    ...Object.keys(opts.userDeclaredFields ?? {}),
  ]);
  const declaredList = [...knownTop];

  for (const k of Object.keys(fields)) {
    if (knownTop.has(k)) continue;
    if (!builtin.openTopLevel) {
      // Trust records (§2.5 & §6.2): undeclared top-level fields are refused!
      if (!newerThanEngine) {
        violations.push({
          path: k,
          reason: "unknown_key",
          message: `${k}: undeclared field is not allowed on ${builtin.type}`,
        });
      }
    } else {
      // Non-trust built-ins: unknown top-level field is kept & ignored, with a near-name warning for typos (`acess` -> `access`)
      const near = nearestName(declaredList, k);
      if (near) {
        warnings.push({
          field: k,
          code: "near_name",
          nearest: near,
          message: `"${k}" is not a declared field on ${builtin.type} (close to "${near}"); kept as an undeclared field.`,
        });
      }
    }
  }

  return { violations, warnings };
}

/**
 * Flatten the old wrapper on an incoming `parachute/theme` or `parachute/setup` write before merge and strict
 * validation (T-798): older docs taught `fields.theme.*` on the theme and `fields.bundle.*` (with `id` for `slug`) on a
 * setup. The wrapper's keys land at the top level, where explicit incoming top-level keys win. Only those two wrapper
 * keys: both types take open top-level keys, so a setup's own `app` or `setup` object stays as written. This never
 * runs `reshape()` on the merged record, so a key that differs from the stored one updates it instead of retyping the
 * record as `parachute/held`. With `forMerge` (a merge-patch update) the wrapper key is set to `null`, so the merge
 * also clears a wrapper an earlier, unflattened write left behind. Any other record is left as it is.
 */
export function flattenLegacyThemeWrite(
  names: readonly string[] | undefined,
  incoming: Record<string, unknown> | undefined,
  opts?: { forMerge?: boolean },
): Record<string, unknown> | undefined {
  if (!incoming || !plain(incoming) || !names?.length) return incoming;
  let b: BuiltinDef | null = null;
  for (const raw of names) {
    if (typeof raw !== "string") continue;
    const clean = raw.trim().replace(/^#/, "");
    const type = typeOfLegacy(clean) ?? clean;
    if (type === "parachute/theme" || type === "parachute/setup") {
      b = builtinOf(type);
      break;
    }
  }
  if (!b) return incoming;
  const key = b.type === "parachute/theme" ? "theme" : "bundle";
  const { [key]: blob, ...rest } = incoming;
  if (!plain(blob)) return incoming;
  const out: Record<string, unknown> = { ...flatOf(b, blob), ...rest };
  if (opts?.forMerge) out[key] = null;
  else delete out[key];
  return out;
}
