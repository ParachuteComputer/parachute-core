/**
 * `parachute/notification` (T-668 Phase 1.4): something to tell one person, shown in their Parachute and sent to
 * their devices. The registry entry is in builtin-types.ts; this module holds the rules the store enforces around it.
 *
 * - **Who it is for** comes from the caller's standing (`standing.person`, a door's signed account claim), never
 *   from the caller: `for` is written by the engine, and a caller that sends one is refused.
 * - **Where it lives**: `Notifications/<for>/<source>/<name>`, every segment made safe. `<source>` is the write
 *   stamp's `via` (the key that wrote it); `<name>` is the leaf of the caller's path, or a time-based name.
 * - **Sealed**: after create only `read_at` changes, and only the person it is for sets it. Vault-wide upkeep that
 *   keeps names valid still reaches one: renaming or deleting a tag, and the rename cascade that rewrites a `[[link]]`
 *   in its body or a path in `target` when the record they name moves. Those change what a name means, not the notice.
 * - **Limits** per `(for, source)` and per `for`: 200 and 400 created a day, 500 live, 200 unread per source.
 * - **Outbox**: the store calls `onNotification` inside the write transaction, so a door's outbox row commits with
 *   the record or not at all. Every notice is reported, `priority: "low"` included: whether a low one pushes is the
 *   outbox consumer's choice, not the engine's.
 *
 * Pure module: no store import, so the REST and MCP doors share these checks with the store.
 */

import { BuiltinRecordError, builtinOf, typedOf, validateBuiltinRecord, type BuiltinDef } from "./builtin-types.js";
import { normalizePath } from "./paths.js";

export const NOTIFICATION_TYPE = "parachute/notification" as const;

export const NOTIFICATION_LIMITS = {
  titleMax: 80,
  groupMax: 64,
  deliverAheadDays: 366,
  expiresDefaultDays: 30,
  expiresMaxDays: 90,
  /** Created per `(for, source)` in the last 24 hours. */
  perSourceDaily: 200,
  /** Created per `for` in the last 24 hours, all sources. */
  perPersonDaily: 400,
  /** Live notifications per `for` in a vault; past it the oldest read one goes. */
  livePerPerson: 500,
  /** Unread notifications per `(for, source)`. */
  unreadPerSource: 200,
  /** Characters of the body a notice event carries. */
  bodyPreview: 140,
  /** History of a deleted notification is pruned this long after the delete, whatever the vault's history policy. */
  historyDays: 30,
} as const;

export const NOTIFICATIONS_ROOT = "Notifications";

const DAY_MS = 86_400_000;

export interface NoticeEvent {
  kind: "notice";
  id: string;
  path: string;
  for: string;
  source: string;
  title: string;
  bodyPreview: string;
  target: string | null;
  priority: "low" | "normal" | "high";
  group: string | null;
  deliverAt: string;
  createdAt: string;
}

export interface ReadEvent {
  kind: "read";
  id: string;
  for: string;
  group: string | null;
  readAt: string;
}

export type NotificationEvent = NoticeEvent | ReadEvent;

/** A door's outbox: called synchronously inside the SQLite write transaction. A throw rolls the write back. */
export type NotificationOutbox = (event: NotificationEvent) => void;

/** The standing this module reads (a subset of the store's `BuiltinWriteStanding`). */
export interface NotificationStanding {
  admin?: boolean;
  scoped?: boolean;
  member?: boolean;
  actor?: string | null;
  via?: string | null;
  /** The account the caller signed in as (a door's signed claim). Absent: no notification may be made. */
  person?: string | null;
}

function refuse(status: 403 | 422 | 429, code: string, message: string, field?: string): never {
  throw new BuiltinRecordError(message, { code, error_type: code, status, ...(field ? { field } : {}) });
}

/** Whether a write names the notification type (as a type, or as a tag the door folds into types). */
export function namesNotification(types: readonly unknown[] | undefined, tags?: readonly unknown[] | undefined): boolean {
  const has = (xs: readonly unknown[] | undefined) =>
    Array.isArray(xs) && xs.some((x) => typeof x === "string" && x.replace(/^#/, "").trim() === NOTIFICATION_TYPE);
  return has(types) || has(tags);
}

/** True for a record typed `parachute/notification`. */
export function isNotification(note: { types?: readonly string[] | null } | null | undefined): boolean {
  return !!note?.types?.includes(NOTIFICATION_TYPE);
}

/** True for a record whose built-in type says `embed: false` (the embedding hook's predicate). */
export function isNoEmbedNote(note: { types?: readonly string[] | null } | null | undefined): boolean {
  const b = typedOf(note?.types ?? []);
  return b?.embed === false;
}

/** Built-in type names never sent to the embedding queue. */
export function noEmbedTypeNames(): string[] {
  return [NOTIFICATION_TYPE].filter((t) => builtinOf(t)?.embed === false);
}

/** One path segment, made safe: no separators, no `.`/`..`, no control characters, never empty. */
export function safeSegment(raw: string | null | undefined, fallback = "unknown"): string {
  let s = String(raw ?? "")
    .normalize("NFKC")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/[/\\]/g, "_")
    .trim();
  if (/^\.+$/.test(s)) s = s.replace(/\./g, "_");
  // by code point, so a cut never leaves half a surrogate pair
  const points = Array.from(s);
  if (points.length > 120) s = points.slice(0, 120).join("");
  return s === "" ? fallback : s;
}

function generatedName(now: Date): string {
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "");
  return `${stamp}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Where a notification lives: `Notifications/<for>/<source>/<name>`. `<name>` is the last segment of the caller's
 * path (so placing an already-placed path is a no-op), or a time-based name when the caller gave none.
 */
export function notificationPath(person: string, source: string | null | undefined, callerPath: string | null | undefined, now = new Date()): string {
  const norm = callerPath ? normalizePath(callerPath) : null;
  const leaf = norm ? norm.split("/").filter(Boolean).pop() : undefined;
  return [NOTIFICATIONS_ROOT, safeSegment(person), safeSegment(source), leaf ? safeSegment(leaf) : generatedName(now)].join("/");
}

/** The source a notification is placed, stamped and counted under: the write's via, else the caller's; trimmed. */
export function notificationSource(via: string | null | undefined, standingVia?: string | null): string | null {
  for (const v of [via, standingVia]) if (typeof v === "string" && v.trim() !== "") return v.trim();
  return null;
}

function personOf(standing: NotificationStanding | undefined): string {
  const p = standing?.person;
  if (typeof p !== "string" || p.trim() === "") {
    refuse(
      403,
      "notification_person_required",
      "A notification is written for the person who signed in, and this credential names no person (an operator, server-wide or service token). Write it with a person's own sign-in.",
    );
  }
  return p;
}

/**
 * What a door does with a create item naming `parachute/notification`, before its `if_exists` lookup: refuses what
 * a notification never takes (`if_exists` update/replace, `links`, a missing person), and gives the path the engine
 * will place it at, plus whether an existing record there is the same person's notification (`if_exists: "ignore"`).
 * Null when the item is not a notification.
 */
export function notificationCreatePlan(
  item: { types?: unknown; tags?: unknown; path?: unknown; links?: unknown },
  ifExists: string | undefined,
  standing: NotificationStanding | undefined,
): { path: string; matches: (existing: { types?: readonly string[] | null; metadata?: Record<string, unknown> | null }) => boolean } | null {
  const tags = Array.isArray(item.tags) ? item.tags : (item.tags && typeof item.tags === "object" ? (item.tags as { add?: unknown[] }).add : undefined);
  if (!namesNotification(Array.isArray(item.types) ? item.types : undefined, tags)) return null;
  if (ifExists === "update" || ifExists === "replace") {
    refuse(
      422,
      "notification_if_exists",
      `A notification can't be changed after it is made, so if_exists "${ifExists}" doesn't apply. Use "ignore" to skip one already sent, or leave it out.`,
      "if_exists",
    );
  }
  if (item.links !== undefined && item.links !== null && !(Array.isArray(item.links) && item.links.length === 0)) {
    refuse(422, "notification_invalid", "A notification links to a record only through its target field.", "links");
  }
  const person = personOf(standing);
  const path = notificationPath(person, notificationSource(standing?.via), typeof item.path === "string" ? item.path : null);
  return {
    path,
    matches: (existing) => isNotification(existing) && existing.metadata?.for === person,
  };
}

const parseDate = (v: unknown): number | null => (typeof v === "string" && !Number.isNaN(Date.parse(v)) ? Date.parse(v) : null);

/**
 * Check a live create and return the fields the engine writes: `for` from standing, `priority` and `expires_at`
 * defaults, every limit on the type. Throws a typed refusal.
 */
export function prepareNotificationCreate(
  input: { id?: string; created_at?: string; metadata?: Record<string, unknown> | null },
  standing: NotificationStanding | undefined,
  now = new Date(),
): Record<string, unknown> {
  const def = builtinOf(NOTIFICATION_TYPE) as BuiltinDef;
  const person = personOf(standing);
  const meta = { ...(input.metadata ?? {}) };
  if ("for" in meta) {
    refuse(422, "notification_field_forbidden", "`for` is written by Parachute from who signed in; leave it out.", "for");
  }
  if (input.id !== undefined) refuse(422, "notification_field_forbidden", "A notification's id is made by Parachute; leave it out.", "id");
  if (input.created_at !== undefined) {
    refuse(422, "notification_field_forbidden", "A notification's created_at is when it is made; leave it out.", "created_at");
  }

  const checked = validateBuiltinRecord(def, meta);
  if (checked.violations.length > 0) {
    const v = checked.violations[0]!;
    const field = v.path.split(/[.[]/)[0]!;
    refuse(422, "notification_invalid", `${NOTIFICATION_TYPE}: ${v.message}`, field);
  }
  const L = NOTIFICATION_LIMITS;
  if ((meta.title as string).trim() === "") refuse(422, "notification_invalid", "title: say something in it", "title");
  if ((meta.title as string).length > L.titleMax) refuse(422, "notification_invalid", `title: at most ${L.titleMax} characters`, "title");
  if (typeof meta.group === "string" && meta.group.length > L.groupMax) {
    refuse(422, "notification_invalid", `group: at most ${L.groupMax} characters`, "group");
  }

  const nowMs = now.getTime();
  let deliverMs = nowMs;
  if (meta.deliver_at != null) {
    const d = parseDate(meta.deliver_at)!;
    if (d > nowMs + L.deliverAheadDays * DAY_MS) {
      refuse(422, "notification_invalid", `deliver_at: at most ${L.deliverAheadDays} days ahead`, "deliver_at");
    }
    deliverMs = Math.max(d, nowMs);
  }
  if (meta.expires_at != null) {
    const e = parseDate(meta.expires_at)!;
    if (e <= deliverMs) refuse(422, "notification_invalid", "expires_at: must be after delivery", "expires_at");
    if (e > deliverMs + L.expiresMaxDays * DAY_MS) {
      refuse(422, "notification_invalid", `expires_at: at most ${L.expiresMaxDays} days after delivery`, "expires_at");
    }
  } else {
    meta.expires_at = new Date(deliverMs + L.expiresDefaultDays * DAY_MS).toISOString();
  }
  if (meta.priority == null) meta.priority = "normal";
  for (const k of Object.keys(meta)) if (meta[k] === null) delete meta[k];
  meta.for = person;
  return meta;
}

/** What may change on an existing notification, and who may make the change. Throws a typed refusal. */
export function checkNotificationUpdate(
  existing: { content?: string | null; path?: string | null; extension?: string | null; createdAt?: string; metadata?: Record<string, unknown> | null },
  next: {
    content?: string;
    append?: string;
    prepend?: string;
    path?: string | null;
    extension?: string | null;
    created_at?: string;
    metadata?: Record<string, unknown>;
    state_transition?: { field: string; from: unknown; to: unknown };
  },
  standing: NotificationStanding | undefined,
): { readAt: string | null } {
  const sealed = (what: string, field?: string): never =>
    refuse(422, "notification_sealed", `A notification is fixed once made: its ${what} can't change. Only the person it is for may mark it read (read_at).`, field);
  if (next.content !== undefined && next.content !== (existing.content ?? "")) sealed("body", "content");
  if (next.append) sealed("body", "content");
  if (next.prepend) sealed("body", "content");
  if (next.path !== undefined && normalizePath(next.path) !== existing.path) sealed("path", "path");
  if (next.extension !== undefined && next.extension !== null && next.extension !== (existing.extension ?? "md")) sealed("extension", "extension");
  if (next.created_at !== undefined && next.created_at !== existing.createdAt) sealed("created_at", "created_at");

  const before = existing.metadata ?? {};
  const after = { ...(next.metadata ?? before) };
  if (next.state_transition) after[next.state_transition.field] = next.state_transition.to;
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  let readChanged = false;
  for (const k of keys) {
    const same = JSON.stringify(before[k] ?? null) === JSON.stringify(after[k] ?? null);
    if (same) continue;
    if (k !== "read_at") sealed(`field "${k}"`, k);
    readChanged = true;
  }
  if (!readChanged) return { readAt: null };

  const forWhom = before.for;
  const person = standing?.person;
  // A key held to a type (scoped) never marks read: reading is the person's own act, through their own sign-in.
  if (typeof person !== "string" || person === "" || person !== forWhom || standing?.scoped === true) {
    refuse(403, "notification_read_forbidden", "Only the person a notification is for marks it read, with their own sign-in.", "read_at");
  }
  const readAt = after.read_at;
  if (readAt !== undefined && readAt !== null && parseDate(readAt) === null) {
    refuse(422, "notification_invalid", "read_at: expected an ISO date string", "read_at");
  }
  return { readAt: before.read_at == null && typeof readAt === "string" ? readAt : null };
}

/**
 * A door's update that also changes tags or links (applied after the record's own write): on a notification it is
 * refused before anything is written, so a refused request never leaves `read_at` set and a `read` event sent.
 */
export function refuseNotificationSideChanges(
  note: { types?: readonly string[] | null } | null | undefined,
  change: { tags?: { add?: unknown; remove?: unknown } | null; links?: { add?: unknown; remove?: unknown } | null },
): void {
  if (!isNotification(note)) return;
  // Any value but nothing or an empty list is a change (or a malformed one the door would act on after the write).
  const given = (x: unknown) => x !== undefined && x !== null && !(Array.isArray(x) && x.length === 0);
  if (given(change.tags?.add) || given(change.tags?.remove)) {
    refuse(422, "notification_sealed", "A notification is fixed once made: its types and tags can't change.", "tags");
  }
  if (given(change.links?.add) || given(change.links?.remove)) {
    refuse(422, "notification_sealed", "A notification is fixed once made: its links can't change.", "links");
  }
}

/** Who may delete a notification: the person it is for, the vault's owner or admin, or the key that created it. */
export function checkNotificationDelete(
  existing: { createdBy?: string | null; createdVia?: string | null; metadata?: Record<string, unknown> | null },
  standing: NotificationStanding | undefined,
  isCreator: boolean,
): void {
  if (!standing) return;
  if (isCreator) return;
  if (standing.scoped !== true) {
    if (standing.admin === true && standing.member !== true) return;
    if (typeof standing.person === "string" && standing.person !== "" && standing.person === existing.metadata?.for) return;
  }
  refuse(
    403,
    "notification_delete_forbidden",
    "A notification is deleted by the person it is for, the vault's owner, or the key that wrote it.",
  );
}

/** The notice a create reports to the outbox. */
export function noticeEvent(note: { id: string; path?: string | null; content?: string | null; createdAt: string; createdVia?: string | null; metadata?: Record<string, unknown> | null }): NoticeEvent {
  const m = note.metadata ?? {};
  return {
    kind: "notice",
    id: note.id,
    path: note.path ?? "",
    for: String(m.for),
    source: note.createdVia ?? "unknown",
    title: String(m.title ?? ""),
    bodyPreview: (note.content ?? "").slice(0, NOTIFICATION_LIMITS.bodyPreview),
    target: typeof m.target === "string" ? m.target : null,
    priority: (m.priority as NoticeEvent["priority"]) ?? "normal",
    group: typeof m.group === "string" ? m.group : null,
    deliverAt: typeof m.deliver_at === "string" ? m.deliver_at : note.createdAt,
    createdAt: note.createdAt,
  };
}

export function readEvent(note: { id: string; metadata?: Record<string, unknown> | null }, readAt: string): ReadEvent {
  const m = note.metadata ?? {};
  return { kind: "read", id: note.id, for: String(m.for), group: typeof m.group === "string" ? m.group : null, readAt };
}
