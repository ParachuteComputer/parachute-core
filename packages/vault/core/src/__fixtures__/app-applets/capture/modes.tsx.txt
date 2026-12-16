// Capture's configurable modes (T-593): each capture is always one markdown note, landing in a mode's resolved folder
// with its optional type and tags. Stored in Parachute/Settings/Capture (backwards-compatible with legacy
// Settings/Capture and folder/type/tag/chips) so both the person and their AI can read or edit modes cleanly.
import { useEffect, useState } from "react";
import { Button, Drawer, Field, List, Page, toast, when } from "parachute";

export type SpeakersMode = boolean | "auto";

export type CaptureMode = {
  id: string;
  name: string;
  folder: string;
  type?: string;
  tags?: string[];
  speakers?: SpeakersMode;
};

export type Choices = {
  folder: string;
  chips: string[];
  put: boolean;
  type: string;
  tag: string;
  modes: (string | CaptureMode)[];
  defaultMode: string;
};

export const INBOX = "Inbox/";
/** Default starter modes when Parachute/Settings/Capture has no configured modes list yet. */
export const STARTER_MODES: readonly CaptureMode[] = [
  { id: "inbox", name: "Inbox", folder: INBOX },
  { id: "journal", name: "Journal", folder: "Journal/{year}/{month}-{day}/", tags: ["journal"] },
  { id: "work-log", name: "Work log", folder: "Work/", tags: ["work-log"] },
  { id: "brainstorming", name: "Brainstorming", folder: "Brainstorming/", tags: ["brainstorm"] },
];

export const DEFAULTS: Choices = {
  folder: INBOX,
  chips: [],
  put: true,
  type: "",
  tag: "",
  modes: [],
  defaultMode: "",
};

/** The types offered beside the vault's own when choosing an optional note type. */
export const OFFERED = ["task", "book", "idea", "event"];
export const NAME = /^[a-z][a-z0-9-]{0,40}$/;
export const TAG = /^[\p{L}\p{N}][\p{L}\p{N}_/-]{0,40}$/u;
const RESERVED_ROOT = /^(applets|parachute|\.parachute|settings)$/i;
const VALID_TOKEN = /\{(?:year|month|day|date)\}/g;

export const Title = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);
export const aOr = (t: string) => (/^[aeiou]/i.test(t) ? "an" : "a");

/** A static folder as a person types it ("Ideas", "/Ideas/", "Work/Ideas") -> "Ideas/"; "" is Inbox/; null if invalid. */
export function folderOf(x: string): string | null {
  const parts = x.trim().replace(/\\/g, "/").split("/").map((s) => s.trim()).filter(Boolean);
  if (!parts.length) return INBOX;
  // (Settings/ holds the applets' settings notes, Capture's among them: no capture lands there)
  if (parts.some((s) => s === "." || s === ".." || /[\u0000-\u001f%]/.test(s)) || RESERVED_ROOT.test(parts[0])) return null;
  return `${parts.join("/")}/`;
}

/** Sanitizes a mode folder template supporting {year}, {month}, {day}, {date}.
 *  No "..", no leading "/", always trailing "/", no reserved root folders, no unknown/unclosed tokens. */
export function sanitizeFolderTemplate(x: string): string | null {
  if (typeof x !== "string") return null;
  const parts = x.trim().replace(/\\/g, "/").split("/").map((s) => s.trim()).filter(Boolean);
  if (!parts.length) return INBOX;
  for (const seg of parts) {
    if (seg === "." || seg === "..") return null;
    // (| divides a mode's line in Parachute/Settings/Capture)
    if (/[\u0000-\u001f%|]/.test(seg)) return null;
    const stripped = seg.replace(VALID_TOKEN, "0");
    if (stripped.includes("{") || stripped.includes("}")) return null;
  }
  const probeFirst = parts[0].replace(VALID_TOKEN, "2026");
  if (RESERVED_ROOT.test(probeFirst)) return null;
  return `${parts.join("/")}/`;
}

/** Resolves {year}, {month}, {day}, {date} in local time (via kit's when.stamp); invalid templates fall back to Inbox/. */
export function resolveFolderTemplate(template: string, at: Date = new Date()): string {
  const safe = sanitizeFolderTemplate(template);
  if (!safe) return INBOX;
  const stamped = when.stamp(at) || when.stamp(new Date());
  const date = stamped.slice(0, 10);
  const [year, month, day] = date.split("-");
  const resolved = safe
    .replace(/\{year\}/g, year)
    .replace(/\{month\}/g, month)
    .replace(/\{day\}/g, day)
    .replace(/\{date\}/g, date);
  return folderOf(resolved) ?? INBOX;
}

/** Static folder prefix before any template token segment (e.g. "Journal/" for "Journal/{year}/{month}-{day}/"). */
export function modeFolderPrefix(template: string): string {
  const safe = sanitizeFolderTemplate(template) ?? INBOX;
  const parts = safe.split("/").filter(Boolean);
  const staticParts: string[] = [];
  for (const p of parts) {
    if (p.includes("{")) break;
    staticParts.push(p);
  }
  return staticParts.length ? `${staticParts.join("/")}/` : "";
}

/** URL/ID-safe slug for a mode, deduplicated against `used`. */
export function slugOf(name: string, used?: Set<string>): string {
  const base = name.toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 36) || "mode";
  if (!used) return base;
  let id = base;
  for (let i = 2; used.has(id); i++) id = `${base.slice(0, 34)}-${i}`;
  used.add(id);
  return id;
}

/** Parses tags from either a comma/space-separated string or an array, returning unique valid tags (without leading #). */
export function parseTags(raw: string | readonly unknown[] | undefined): string[] {
  const list = typeof raw === "string"
    ? raw.split(/[,\s]+/).map((s) => s.trim()).filter(Boolean)
    : Array.isArray(raw) ? raw.filter((s): s is string => typeof s === "string").map((s) => s.trim()).filter(Boolean) : [];
  const out: string[] = [];
  for (const item of list) {
    const clean = item.replace(/^#+/, "");
    if (clean && TAG.test(clean) && !out.includes(clean)) out.push(clean);
  }
  return out;
}

/** Validates a comma/space-separated tag input string; returns null if any token is invalid. */
export function validateTagsInput(raw: string): string[] | null {
  const tokens = raw.split(/[,\s]+/).map((s) => s.trim()).filter(Boolean);
  const out: string[] = [];
  for (const tok of tokens) {
    const clean = tok.replace(/^#+/, "");
    if (!clean || !TAG.test(clean)) return null;
    if (!out.includes(clean)) out.push(clean);
  }
  return out;
}

/** Parses an optional `speakers` setting (`true`, `false`, `"auto"`). */
export function parseSpeakers(raw: unknown): SpeakersMode | undefined {
  if (typeof raw === "boolean") return raw;
  if (typeof raw === "string") {
    const v = raw.trim().toLowerCase();
    if (v === "true" || v === "yes" || v === "on") return true;
    if (v === "false" || v === "no" || v === "off") return false;
    if (v === "auto") return "auto";
  }
  return undefined;
}

/** Serializes a mode cleanly (omitting empty optional type/tags/speakers). */
export function serializeMode(m: CaptureMode): CaptureMode {
  const cleanName = m.name.replace(/\|/g, " ").replace(/\s+/g, " ").trim().slice(0, 48) || "Mode";
  const out: CaptureMode = { id: m.id, name: cleanName, folder: sanitizeFolderTemplate(m.folder) ?? INBOX };
  if (m.type && NAME.test(m.type)) out.type = m.type;
  const tags = parseTags(m.tags);
  if (tags.length) out.tags = tags;
  const speakers = parseSpeakers(m.speakers);
  if (speakers !== undefined) out.speakers = speakers;
  return out;
}

/** Encodes a mode as a single plain, human- and AI-legible string for Parachute/Settings/Capture's fields
 *  (the sealed vault module allows plain values and arrays of plain values in fields, never nested objects):
 *  e.g. "journal | Journal | Journal/{year}/{month}-{day}/ | #journal"
 *       "essays | Essays | Essays/ | type:essay | #essay #draft"
 *       "meeting | Meeting | Meetings/ | #meeting | speakers:true" */
export function encodeMode(m: CaptureMode): string {
  const clean = serializeMode(m);
  const parts = [clean.id, clean.name, clean.folder];
  if (clean.type) parts.push(`type:${clean.type}`);
  if (clean.tags?.length) parts.push(clean.tags.map((t) => `#${t}`).join(" "));
  if (clean.speakers !== undefined) parts.push(`speakers:${clean.speakers}`);
  return parts.join(" | ");
}

/** Decodes one mode entry from either Capture's plain-string format, JSON string, or a structured object
 *  (e.g. written directly into Parachute/Settings/Capture by an AI). */
export function decodeMode(item: unknown): Record<string, unknown> | null {
  if (item && typeof item === "object" && !Array.isArray(item)) return item as Record<string, unknown>;
  if (typeof item !== "string") return null;
  const trimmed = item.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch { /* fall through to pipe parser */ }
  }
  const parts = trimmed.split("|").map((s) => s.trim()).filter(Boolean);
  if (parts.length < 2) return null;
  // Support both "id | Name | Folder | ..." and shorter "Name | Folder | ...": a folder has a slash, so the short form
  // is the one whose second part has it and whose third doesn't ("Work log | Work/ | work-log")
  let id = "", name = "", folder = INBOX, restIdx = 2;
  const short = parts[1].includes("/") && !(parts[2] ?? "").includes("/");
  if (!short && parts.length >= 3 && !/^(?:type:|speakers:|#)/i.test(parts[2])) {
    id = parts[0];
    name = parts[1];
    folder = parts[2];
    restIdx = 3;
  } else {
    name = parts[0];
    folder = parts[1];
    restIdx = 2;
  }
  let type = "";
  let speakers: SpeakersMode | undefined;
  const tags: string[] = [];
  for (const seg of parts.slice(restIdx)) {
    if (/^type:/i.test(seg)) type = seg.slice(5).trim();
    else if (/^speakers:/i.test(seg)) {
      const parsed = parseSpeakers(seg.slice(9).trim());
      if (parsed !== undefined) speakers = parsed;
    } else tags.push(...parseTags(seg));
  }
  return { id, name, folder, ...(type ? { type } : {}), ...(tags.length ? { tags } : {}), ...(speakers !== undefined ? { speakers } : {}) };
}

/** Sanitizes a list of mode entries (from Parachute/Settings/Capture, which may be plain strings or AI-written objects). */
export function sanitizeModes(raw: unknown): CaptureMode[] {
  if (!Array.isArray(raw)) return [];
  const used = new Set<string>();
  const out: CaptureMode[] = [];
  for (const item of raw) {
    const obj = decodeMode(item);
    if (!obj) continue;
    const rawName = typeof obj.name === "string" ? obj.name.trim() : "";
    const rawId = typeof obj.id === "string" ? obj.id.trim() : "";
    const name = (rawName || (rawId ? Title(rawId.replace(/-/g, " ")) : "")).slice(0, 48);
    if (!name) continue;
    const id = slugOf(rawId || name, used);
    const folder = typeof obj.folder === "string" ? (sanitizeFolderTemplate(obj.folder) ?? INBOX) : INBOX;
    const type = typeof obj.type === "string" && NAME.test(obj.type.trim()) ? obj.type.trim() : "";
    const rawTags = Array.isArray(obj.tags) || typeof obj.tags === "string" ? obj.tags as string | unknown[] : typeof obj.tag === "string" ? [obj.tag] : [];
    const tags = parseTags(rawTags);
    const speakers = parseSpeakers(obj.speakers);
    out.push(serializeMode({ id, name, folder, ...(type ? { type } : {}), ...(tags.length ? { tags } : {}), ...(speakers !== undefined ? { speakers } : {}) }));
  }
  return out;
}

/** Resolves effective modes + defaultMode from Parachute/Settings/Capture fields, preserving legacy folder/type/tag seamlessly. */
export function resolveModes(raw: Partial<Choices>, saved: boolean): { modes: CaptureMode[]; defaultMode: string; legacy: { folder: string; type: string; tag: string } } {
  const legacyFolder = typeof raw.folder === "string" ? (sanitizeFolderTemplate(raw.folder) ?? INBOX) : INBOX;
  const legacyType = typeof raw.type === "string" && NAME.test(raw.type) ? raw.type : "";
  const legacyTag = typeof raw.tag === "string" && TAG.test(raw.tag) ? raw.tag : "";
  const legacy = { folder: legacyFolder, type: legacyType, tag: legacyTag };

  const configured = sanitizeModes(raw.modes);
  if (configured.length > 0) {
    const def = typeof raw.defaultMode === "string" && configured.some((m) => m.id === raw.defaultMode)
      ? raw.defaultMode
      : configured[0].id;
    return { modes: configured, defaultMode: def, legacy };
  }

  // No configured modes yet: if an existing settings note customized folder/type/tag, preserve it as the default mode;
  // its chips (a type for one capture) become modes of that type in the same folder.
  const chips = saved && Array.isArray(raw.chips) ? [...new Set(raw.chips.filter((x): x is string => typeof x === "string" && NAME.test(x)))] : [];
  const withChips = (modes: CaptureMode[]) => {
    const used = new Set(modes.map((m) => m.id));
    return [...modes, ...chips.filter((c) => !used.has(c) && c !== legacyType).map((c) => serializeMode({ id: c, name: Title(c), folder: legacyFolder, type: c, tags: legacyTag ? [legacyTag] : [] }))];
  };
  const hasLegacyCustom = saved && (legacyFolder !== INBOX || legacyType !== "" || legacyTag !== "" || chips.length > 0);
  if (hasLegacyCustom) {
    if (legacyFolder === INBOX) {
      const inboxMode = serializeMode({ id: "inbox", name: "Inbox", folder: INBOX, type: legacyType, tags: legacyTag ? [legacyTag] : [] });
      return {
        modes: withChips([inboxMode, ...STARTER_MODES.slice(1).map(serializeMode)]),
        defaultMode: "inbox",
        legacy,
      };
    }
    // (named by its last folder: Inbox/Ideas/ is Ideas, and the plain Inbox mode stays)
    const label = legacyFolder.split("/").filter(Boolean).pop() || "Default";
    const used = new Set<string>();
    const customId = slugOf(label, used);
    const customMode = serializeMode({ id: customId, name: label, folder: legacyFolder, type: legacyType, tags: legacyTag ? [legacyTag] : [] });
    const rest = STARTER_MODES.filter((m) => m.id !== customId).map((m) => {
      used.add(m.id);
      return serializeMode(m);
    });
    return { modes: withChips([customMode, ...rest]), defaultMode: customMode.id, legacy };
  }

  return { modes: STARTER_MODES.map(serializeMode), defaultMode: "inbox", legacy };
}

/** Builds a Parachute/Settings/Capture Choices payload keeping legacy folder/type/tag in sync with the default mode.
 *  Modes are stored as plain strings so they pass the sealed vault module's plain-field contract cleanly. */
export function buildChoices(modes: readonly CaptureMode[], defaultModeId: string, base: Partial<Choices>): Choices {
  const cleanModes = modes.map(serializeMode);
  const safeModes = cleanModes.length ? cleanModes : STARTER_MODES.map(serializeMode);
  const def = safeModes.find((m) => m.id === defaultModeId) ?? safeModes[0];
  return {
    // (an older Capture reads `folder` alone and knows no {year}: it gets the fixed part, Journal/ for a dated Journal)
    folder: modeFolderPrefix(def.folder) || INBOX,
    chips: Array.isArray(base.chips) ? [...new Set(base.chips.filter((x) => typeof x === "string" && NAME.test(x)))] : [],
    put: typeof base.put === "boolean" ? base.put : true,
    type: def.type ?? "",
    tag: def.tags?.[0] ?? "",
    modes: safeModes.map(encodeMode),
    defaultMode: def.id,
  };
}

/** Escapes regex metacharacters in a literal string. */
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Builds a RegExp that matches paths inside a mode's folder template (including resolved date segments). */
function templateRegex(template: string): RegExp {
  const safe = sanitizeFolderTemplate(template) ?? INBOX;
  const pattern = safe
    .split(/(\{(?:year|month|day|date)\})/)
    .map((part) => {
      if (part === "{year}") return "\\d{4}";
      if (part === "{month}" || part === "{day}") return "\\d{2}";
      if (part === "{date}") return "\\d{4}-\\d{2}-\\d{2}";
      return escapeRe(part);
    })
    .join("");
  return new RegExp(`^${pattern}`);
}

/** Whether a note's path is already inside a mode's folder (any date, for a dated one): moving it there again does nothing. */
export const inModeFolder = (path: string, m: CaptureMode) => {
  const dir = path.slice(0, path.lastIndexOf("/") + 1);
  return new RegExp(`${templateRegex(m.folder).source}$`).test(dir);
};

/** Detects which configured mode a note currently belongs to (for showing its mode & swapping tags on move). */
export function modeOfRecord(
  rec: { path: string; types?: readonly string[]; tags?: readonly string[] },
  modes: readonly CaptureMode[],
): CaptureMode | null {
  const rTags = new Set(rec.tags ?? []);
  const rTypes = new Set(rec.types ?? []);
  let best: { mode: CaptureMode; score: number } | null = null;
  for (const m of modes) {
    const exact = templateRegex(m.folder).test(rec.path);
    const prefix = modeFolderPrefix(m.folder);
    const prefixMatch = !!prefix && rec.path.startsWith(prefix);
    if (!exact && !prefixMatch) continue;
    let score = exact ? 100 + m.folder.length : 10 + prefix.length;
    if (m.type && rTypes.has(m.type)) score += 30;
    const mTags = m.tags ?? [];
    if (mTags.length > 0 && mTags.every((t) => rTags.has(t))) score += 20 + mTags.length;
    if (!best || score > best.score) best = { mode: m, score };
  }
  return best?.mode ?? null;
}

/** Computes the exact tag and type additions/removals when moving a note from `fromMode` to `toMode`.
 *  Preserves all unrelated user tags and types cleanly. */
export function computeModeSwap(
  rec: { types?: readonly string[]; tags?: readonly string[] },
  fromMode: CaptureMode | null,
  toMode: CaptureMode,
): { addTags: string[]; removeTags: string[]; addTypes: string[]; removeTypes: string[] } {
  const hasTags = rec.tags ?? [];
  const hasTypes = rec.types ?? [];
  const toTags = toMode.tags ?? [];
  const fromTags = fromMode?.tags ?? [];
  const toType = toMode.type ?? "";
  const fromType = fromMode?.type ?? "";

  const addTags = toTags.filter((t) => !hasTags.includes(t));
  const removeTags = fromTags.filter((t) => !toTags.includes(t) && hasTags.includes(t));
  const addTypes = toType && !hasTypes.includes(toType) ? [toType] : [];
  const removeTypes = fromType && fromType !== toType && hasTypes.includes(fromType) ? [fromType] : [];
  return { addTags, removeTags, addTypes, removeTypes };
}

/** Subtle one-line hint for a mode row: folder template + optional type + tags + speakers. */
export function modeHint(m: CaptureMode): string {
  const parts = [m.folder];
  if (m.type) parts.push(m.type);
  if (m.tags?.length) parts.push(m.tags.map((t) => `#${t}`).join(" "));
  if (m.speakers === true) parts.push("speakers");
  else if (m.speakers === "auto") parts.push("speakers: auto");
  return parts.join(" · ");
}

const speakersNote = (s: SpeakersMode | undefined) => (s === true ? " · ask for speakers" : s === "auto" ? " · speakers auto" : s === false ? " · speakers off" : "");

/** Plain, AI-legible explanation written into Parachute/Settings/Capture's body. */
export function explainChoices(c: Choices): string {
  const { modes, defaultMode } = resolveModes(c, true);
  const def = modes.find((m) => m.id === defaultMode) ?? modes[0];
  const lines = [
    `Captures land in ${def.folder}${def.type ? `, as ${aOr(def.type)} ${def.type}` : ""}${def.tags?.length ? `, tagged ${def.tags.join(", ")}` : ""} by default (${def.name}).`,
    "Capture follows modes and defaultMode; folder, type and tag repeat the default mode for older versions of Capture.",
    "Optional speakers field on a mode (`speakers:true`, `speakers:false`, or `speakers:auto`) asks the vault to separate speakers on voice captures.",
    "Configured capture modes (each capture is one note):",
    ...modes.map((m) => `- ${m.name} (${m.id}): ${m.folder}${m.type ? ` · type ${m.type}` : ""}${m.tags?.length ? ` · tags ${m.tags.join(", ")}` : ""}${speakersNote(m.speakers)}${m.id === def.id ? " · default" : ""}`),
  ];
  return lines.join("\n");
}

export const MODE_CSS = `
.cap-mode-pill { border-radius: var(--radius-pill); margin-inline-start: auto; border-color: var(--field-border); background: var(--fill); color: var(--ink); font-weight: 500; }
.cap-mode-pill.cap-mode-active { border-color: var(--accent); background: var(--accent-fill); color: var(--accent-text); font-weight: 600; }
.cap-mode-form { display: grid; gap: var(--s2); }
.cap-mode-hint { margin: 0 0 var(--s2); color: var(--ink-muted); font-size: var(--fs-small); }
.cap-said-actions { display: inline-flex; flex-wrap: wrap; align-items: center; gap: var(--s2); }
.cap-said-wrap { margin-bottom: var(--s3); }
`;

/** Sheet opened by tapping Capture's Mode Pill: pick active mode for this sitting, or add/manage modes. */
export function ModePicker({
  modes, activeId, defaultId, onSelect, onAdd, onManage, onClose,
}: {
  modes: readonly CaptureMode[];
  activeId: string;
  defaultId: string;
  onSelect: (id: string) => void;
  onAdd: () => void;
  onManage: () => void;
  onClose: () => void;
}) {
  return (
    <Drawer open onClose={onClose} title="Capture mode">
      <List
        label="Modes"
        hideLabel
        rows={modes.map((m) => ({
          key: m.id,
          title: m.name,
          meta: modeHint(m),
          badge: m.id === defaultId ? "default" : undefined,
          check: m.id === activeId,
          onPress: () => { onSelect(m.id); onClose(); },
        }))}
      />
      <div className="pa-actions">
        <Button small kind="plain" onClick={() => { onClose(); onAdd(); }}>+ Add mode</Button>
        <Button small kind="quiet" onClick={() => { onClose(); onManage(); }}>Manage modes</Button>
      </div>
    </Drawer>
  );
}

export type ModeDraft = { name: string; folder: string; type: string; tags: string[]; speakers?: SpeakersMode };

/** Sheet for adding a new mode or editing an existing one (name, folder template, tags, optional type, optional speakers). */
export function ModeEditorDrawer({
  editing, isDefault, canRemove, canMoveUp, canMoveDown, types, onSave, onMakeDefault, onMove, onRemove, onClose,
}: {
  editing: CaptureMode | null;
  isDefault: boolean;
  canRemove: boolean;
  canMoveUp: boolean;
  canMoveDown: boolean;
  types: readonly string[];
  onSave: (draft: ModeDraft) => Promise<void>;
  onMakeDefault?: () => Promise<void>;
  onMove?: (dir: -1 | 1) => Promise<void>;
  onRemove?: () => Promise<void>;
  onClose: () => void;
}) {
  const [name, setName] = useState(editing?.name ?? "");
  const [folder, setFolder] = useState(editing?.folder ?? "");
  const [tagsText, setTagsText] = useState((editing?.tags ?? []).join(", "));
  const [type, setType] = useState(editing?.type ?? "");
  const [speakers, setSpeakers] = useState<SpeakersMode | undefined>(editing?.speakers);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setName(editing?.name ?? "");
    setFolder(editing?.folder ?? "");
    setTagsText((editing?.tags ?? []).join(", "));
    setType(editing?.type ?? "");
    setSpeakers(editing?.speakers);
  }, [editing?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const offered = [...new Set([...types, ...(type ? [type] : [])])];

  const submit = async () => {
    const cleanName = name.trim();
    if (!cleanName) { toast("Give the mode a name.", { error: true }); return; }
    const rawFolder = folder.trim() || `${cleanName}/`;
    const cleanFolder = sanitizeFolderTemplate(rawFolder);
    if (!cleanFolder) { toast("That isn't a folder a note can go in.", { error: true }); return; }
    const cleanTags = validateTagsInput(tagsText);
    if (!cleanTags) { toast("A tag is one word.", { error: true }); return; }
    setBusy(true);
    try {
      await onSave({ name: cleanName, folder: cleanFolder, type, tags: cleanTags, ...(speakers !== undefined ? { speakers } : {}) });
      onClose();
    } catch (e: any) {
      toast(`Not saved: ${e?.message ?? e}`, { error: true });
    } finally {
      setBusy(false);
    }
  };

  const runAction = async (fn: () => Promise<void>) => {
    setBusy(true);
    try { await fn(); }
    catch (e: any) { toast(`Not saved: ${e?.message ?? e}`, { error: true }); }
    finally { setBusy(false); }
  };

  return (
    <Drawer open onClose={onClose} title={editing ? `Edit ${editing.name}` : "Add mode"}>
      <div className="cap-mode-form">
        <Field label="Name" placeholder="e.g. Essays" value={name} onChange={setName} />
        <Field label="Folder" placeholder="e.g. Essays/ or Journal/{year}/{month}-{day}/" value={folder} onChange={setFolder} />
        <p className="cap-mode-hint">Supports {"{year}"}, {"{month}"}, {"{day}"}, {"{date}"} in local time.</p>
        <Field label="Tags" placeholder="Optional, comma-separated (e.g. essay)" value={tagsText} onChange={setTagsText} />
        {offered.length > 0 && (
          <>
            <h3 className="pa-list-label" id="mode-type-label">Note type (optional)</h3>
            <div className="pa-actions" role="group" aria-labelledby="mode-type-label">
              {["", ...offered].map((t) => (
                <Button key={t || "plain"} small kind={type === t ? "primary" : "quiet"} aria-pressed={type === t} onClick={() => setType(t)}>
                  {t ? Title(t) : "Plain note"}
                </Button>
              ))}
            </div>
          </>
        )}
        <div className="pa-actions">
          <Button
            small
            kind={speakers === true || speakers === "auto" ? "plain" : "quiet"}
            aria-pressed={speakers === true || speakers === "auto"}
            aria-label="Ask for speakers"
            // on (`true`, or the settings' "auto", kept until tapped) or off (none)
            onClick={() => setSpeakers(speakers === true || speakers === "auto" ? (editing?.speakers === false ? false : undefined) : true)}
          >
            {speakers === true || speakers === "auto" ? "✓ Ask for speakers" : "Ask for speakers"}
          </Button>
        </div>
        {speakers === "auto" && <p className="cap-mode-hint">On as your settings say: speakers auto.</p>}
        <div className="pa-actions">
          <Button kind="primary" busy={busy} onClick={() => void submit()}>{editing ? "Save mode" : "Add mode"}</Button>
          <Button kind="quiet" disabled={busy} onClick={onClose}>Cancel</Button>
        </div>
        {editing && (
          <div className="pa-actions">
            {!isDefault && onMakeDefault && <Button small kind="plain" disabled={busy} onClick={() => void runAction(async () => { await onMakeDefault(); onClose(); })}>Make default</Button>}
            {canMoveUp && onMove && <Button small kind="quiet" disabled={busy} onClick={() => void runAction(() => onMove(-1))}>Move up</Button>}
            {canMoveDown && onMove && <Button small kind="quiet" disabled={busy} onClick={() => void runAction(() => onMove(1))}>Move down</Button>}
            {canRemove && onRemove && <Button small kind="quiet" disabled={busy} onClick={() => void runAction(async () => { await onRemove(); onClose(); })}>Remove mode</Button>}
          </div>
        )}
      </div>
    </Drawer>
  );
}

/** Settings / Manage modes screen: add, edit, reorder, remove modes, and pick the default mode. */
export function ManageModesScreen({
  modes, defaultId, types, onSaveModes,
}: {
  modes: readonly CaptureMode[];
  defaultId: string;
  types: readonly string[];
  onSaveModes: (nextModes: CaptureMode[], nextDefaultId: string) => Promise<void>;
}) {
  const [editingId, setEditingId] = useState<string | "new" | null>(null);
  const editingIdx = editingId && editingId !== "new" ? modes.findIndex((m) => m.id === editingId) : -1;
  const editing = editingIdx >= 0 ? modes[editingIdx] : null;

  const saveDraft = async (draft: ModeDraft) => {
    if (editing) {
      const next = modes.map((m) => (m.id === editing.id ? serializeMode({ id: m.id, name: draft.name, folder: draft.folder, type: draft.type, tags: draft.tags, speakers: draft.speakers }) : m));
      await onSaveModes(next, defaultId);
      toast(`Saved ${draft.name}.`);
      return;
    }
    const used = new Set(modes.map((m) => m.id));
    const added = serializeMode({ id: slugOf(draft.name, used), ...draft });
    await onSaveModes([...modes, added], defaultId);
    toast(`Added ${added.name}.`);
  };

  const moveMode = async (dir: -1 | 1) => {
    if (editingIdx < 0) return;
    const to = editingIdx + dir;
    if (to < 0 || to >= modes.length) return;
    const next = [...modes];
    const [item] = next.splice(editingIdx, 1);
    next.splice(to, 0, item);
    await onSaveModes(next, defaultId);
  };

  const removeMode = async () => {
    if (!editing || modes.length <= 1) return;
    const next = modes.filter((m) => m.id !== editing.id);
    const nextDef = editing.id === defaultId ? next[0].id : defaultId;
    await onSaveModes(next, nextDef);
    toast(`Removed ${editing.name}.`);
  };

  return (
    <Page title="Capture settings">
      <p>How Capture works on every device. Kept in your vault as the note Parachute/Settings/Capture, which your AI can read too.</p>
      <List
        label="Capture modes"
        rows={modes.map((m) => ({
          key: m.id,
          title: m.name,
          meta: modeHint(m),
          badge: m.id === defaultId ? "default" : undefined,
          go: true,
          onPress: () => setEditingId(m.id),
        }))}
      />
      <div className="pa-actions">
        <Button kind="primary" onClick={() => setEditingId("new")}>+ Add mode</Button>
      </div>
      {editingId !== null && (
        <ModeEditorDrawer
          editing={editing}
          isDefault={!!editing && editing.id === defaultId}
          canRemove={modes.length > 1}
          canMoveUp={editingIdx > 0}
          canMoveDown={editingIdx >= 0 && editingIdx < modes.length - 1}
          types={types}
          onSave={saveDraft}
          onMakeDefault={editing ? async () => { await onSaveModes([...modes], editing.id); toast(`${editing.name} is now the default mode.`); } : undefined}
          onMove={moveMode}
          onRemove={removeMode}
          onClose={() => setEditingId(null)}
        />
      )}
    </Page>
  );
}
