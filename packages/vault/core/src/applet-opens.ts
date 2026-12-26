/**
 * The app's own rules for an applet's `opens` (T-476), in one place: app-links.ts builds `open_in` from them and
 * applet-record.ts's advice reads them, so the two never disagree about whether the app honours an applet's `opens`
 * (which records it then claims is another matter: {@link Opens}).
 * Pure; of the vault's it imports only how a type is named.
 */
import { isNamespacedType } from "./type-names.js";
/** One entry of an applet's `opens`: notes with the type or a subtype of it, under the folder. The app's own check
 *  (`claimOf`) knows a subtype only by name (`recipe/soup`) until it asks the vault for the hierarchy. */
export interface Opens {
  type: string;
  path: string;
  screen?: string;
}
// The app's own rules for `opens` (ParachuteComputer/parachute src/applet/opens.ts `parseOpens`), kept in step with
// it: anything wrong refuses the whole list there, so it names nothing here. Two things this doesn't know: a vault's
// role tags, which the app drops per vault, and the whole of the app's manifest rules (an applet counts here when
// the vault's own check, applet-record.ts, passes it; the app may still refuse it for a rule that check leaves to
// the app). A link to such an applet opens it, or its card, without the record: never somewhere else.
const TYPE = /^[a-z0-9][a-z0-9_-]*(?:\/[a-z0-9][a-z0-9_-]*)*$/;
/** A personal type, or an app's own or a shared one (`dev.example.app/thing`, at most 128 characters). */
const openable = (type: string) => (type.length <= 64 && TYPE.test(type)) || isNamespacedType(type);
const RESERVED_TYPES = ["applet", "view", "capture", "component", "publish"];
const RESERVED_FOLDERS = [".parachute/", "applets/"];
export const reservedType = (type: string) => {
  const t = type.toLowerCase();
  return RESERVED_TYPES.some((r) => t === r || t.startsWith(`${r}/`)) || t.startsWith("parachute");
};
/** Anything invisible, as the app counts it (its contract.ts `hasHidden`): controls, formats, unassigned and
 *  ignorable code points, the braille blank, the Unicode line separators. A name or folder holding one is refused. */
export const HIDDEN = /[\p{Cc}\p{Cf}\p{Co}\p{Cn}\p{Cs}\p{Default_Ignorable_Code_Point}\u2800\u2028\u2029]/u;
/** A plain folder ending in `/`: no empty, `.` or `..` part, nothing invisible, no backslash or `%`. */
export const isFolder = (raw: unknown): raw is string =>
  typeof raw === "string" && raw.length >= 2 && raw.length <= 300 && raw.endsWith("/") && !raw.startsWith("/") && !HIDDEN.test(raw) && !/[\\%]/.test(raw) && !raw.slice(0, -1).split("/").some((p) => p === "" || p === "." || p === "..");
const SCREEN_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const plainObject = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);

export function opensOf(applet: { metadata?: Record<string, unknown> | null }): Opens[] {
  const raw = applet.metadata?.opens;
  // Schema 34 (T-643): the manifest's keys are the record's own top-level fields (`access`, `screens`).
  const manifest = applet.metadata;
  if (!Array.isArray(raw) || raw.length > 8 || !plainObject(manifest)) return [];
  // the folders the manifest may read, and its screens
  const access = Array.isArray(manifest.access) && plainObject(manifest.access[0]) && Array.isArray(manifest.access[0].allow) ? manifest.access[0].allow : [];
  const reads = access.filter((r): r is { path: string; verbs: unknown[] } => plainObject(r) && typeof r.path === "string" && Array.isArray(r.verbs) && r.verbs.includes("read")).map((r) => r.path);
  // an applet that names no screens has one, `home` (the app's manifest.ts)
  // (and one whose `screens` the app refuses, it refuses whole: a short list of {id, name}, each id once)
  const listed = manifest.screens === undefined ? [] : manifest.screens;
  if (!Array.isArray(listed) || listed.length > 8) return [];
  const named: string[] = [];
  for (const x of listed) {
    if (!plainObject(x) || Object.keys(x).some((k) => k !== "id" && k !== "name")) return [];
    if (typeof x.id !== "string" || x.id.length > 40 || !SCREEN_ID.test(x.id) || named.includes(x.id)) return [];
    if (typeof x.name !== "string" || !x.name.trim() || /[\n\t]/.test(x.name) || HIDDEN.test(x.name)) return [];
    named.push(x.id);
  }
  const screens = named.length ? named : ["home"];
  const out: Opens[] = [];
  for (const e of raw) {
    if (!plainObject(e) || Object.keys(e).some((k) => !["type", "path", "screen"].includes(k))) return [];
    const { type, path, screen } = e;
    if (typeof type !== "string" || !openable(type) || reservedType(type)) return [];
    if (!isFolder(path) || RESERVED_FOLDERS.some((f) => path.toLowerCase().startsWith(f))) return [];
    if (!reads.some((r) => path.startsWith(r))) return [];
    if (screen !== undefined && (typeof screen !== "string" || !screens.includes(screen))) return [];
    if (out.some((o) => o.type === type && o.path === path)) return [];
    out.push({ type, path, ...(typeof screen === "string" ? { screen } : {}) });
  }
  return out;
}
