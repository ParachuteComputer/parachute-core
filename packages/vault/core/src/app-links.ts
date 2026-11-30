/**
 * Links into the person's own Parachute app (T-476; Aaron, 11-29: "if an applet gets created, they ideally should
 * get a link to that applet within their parachute app, which for most people will live at my.parachute.computer but
 * for some people will live differently").
 *
 * A door knows one thing, its **app address**: the origin where this vault's person opens the Parachute app in a
 * browser (Parachute Cloud: my.parachute.computer; a box: `server.app_origin`, or its own origin when it serves the
 * app at its front page; none when there is no web app). From it and the vault's name this file makes the three
 * addresses, which are the app's own routes and stay as they are:
 *
 *   <app>/v/<vault>/n/<id>                    a record: in Vault, or in the applet the person's app opens its kind with
 *   <app>/v/<vault>/a/<applet's id>           an applet
 *   <app>/v/<vault>/a/<applet's id>?note=<id> a record in a named applet (the applet's `opens` must claim it)
 *
 * A write's reply carries them ready (`link`, `open_in`), so an AI never builds one; `vault-info` names the app's
 * address beside the vault's other coordinates. With no app address there is no link at all: an address that would
 * not open is worse than none. Pure; no store.
 */
import { APPLET_TAG, appletProblems, type AppletRecordLike } from "./applet-record.js";

/** Where the person's Parachute app is, and this vault's name in it. */
export interface AppAddress {
  /** An origin: `https://my.parachute.computer`. */
  origin: string;
  vault: string;
}

/** An origin a link can be built on: https, or http on loopback (a box on its own machine). Else null. */
export function appOrigin(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return null;
  }
  const loopback = u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "[::1]";
  if (!(u.protocol === "https:" || (u.protocol === "http:" && loopback))) return null;
  if (u.username || u.password || (u.pathname !== "/" && u.pathname !== "") || u.search || u.hash) return null;
  return u.origin;
}

const enc = encodeURIComponent;
const base = (a: AppAddress) => `${a.origin.replace(/\/+$/, "")}/v/${enc(a.vault)}`;
export const recordLink = (a: AppAddress, id: string) => `${base(a)}/n/${enc(id)}`;
export const appletLink = (a: AppAddress, appletId: string) => `${base(a)}/a/${enc(appletId)}`;
export function recordInAppletLink(a: AppAddress, appletId: string, id: string, screen?: string): string {
  const q = new URLSearchParams({ note: id });
  if (screen) q.set("screen", screen);
  return `${appletLink(a, appletId)}?${q}`;
}
/** The address of any record, for `vault-info`: an AI that only read a record can still link it. */
export const recordLinkTemplate = (a: AppAddress) => `${base(a)}/n/<id>`;

export interface LinkedRecord extends AppletRecordLike {
  id: string;
  path?: string | null;
}

/** One entry of an applet's `opens`: notes with the type, under the folder. */
interface Opens {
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
const RESERVED_TYPES = ["applet", "view", "capture", "component", "publish"];
const RESERVED_FOLDERS = [".parachute/", "applets/"];
export const reservedType = (type: string) => {
  const t = type.toLowerCase();
  return RESERVED_TYPES.some((r) => t === r || t.startsWith(`${r}/`)) || t.startsWith("parachute");
};
/** Anything invisible, as the app counts it (its contract.ts `hasHidden`): controls, formats, unassigned and
 *  ignorable code points, the braille blank, the Unicode line separators. A name or folder holding one is refused. */
const HIDDEN = /[\p{Cc}\p{Cf}\p{Co}\p{Cn}\p{Cs}\p{Default_Ignorable_Code_Point}\u2800\u2028\u2029]/u;
/** A plain folder ending in `/`: no empty, `.` or `..` part, nothing invisible, no backslash or `%`. */
const folder = (raw: unknown): raw is string =>
  typeof raw === "string" && raw.length >= 2 && raw.length <= 300 && raw.endsWith("/") && !raw.startsWith("/") && !HIDDEN.test(raw) && !/[\\%]/.test(raw) && !raw.slice(0, -1).split("/").some((p) => p === "" || p === "." || p === "..");
const SCREEN_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const plainObject = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);

function opensOf(applet: LinkedRecord): Opens[] {
  const raw = applet.metadata?.opens;
  const manifest = applet.metadata?.applet;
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
    if (typeof type !== "string" || type.length > 64 || !TYPE.test(type) || reservedType(type)) return [];
    if (!folder(path) || RESERVED_FOLDERS.some((f) => path.toLowerCase().startsWith(f))) return [];
    if (!reads.some((r) => path.startsWith(r))) return [];
    if (screen !== undefined && (typeof screen !== "string" || !screens.includes(screen))) return [];
    if (out.some((o) => o.type === type && o.path === path)) return [];
    out.push({ type, path, ...(typeof screen === "string" ? { screen } : {}) });
  }
  return out;
}
/** The app's claim rule: the record carries the type (or a tag beneath it) and sits strictly inside the folder
 *  (its extension is no part of its path here: a record's `path` has none). */
function claim(opens: readonly Opens[], r: LinkedRecord): Opens | null {
  const path = r.path ?? "";
  const plain = !!path && !/[\u0000-\u001f\\]/.test(path) && !path.split("/").some((p) => p === "." || p === ".." || p === "");
  return opens.find((o) => plain && path.startsWith(o.path) && path.length > o.path.length && (r.tags ?? []).some((t) => t === o.type || t.startsWith(`${o.type}/`))) ?? null;
}

const isApplet = (r: AppletRecordLike) => (r.tags ?? []).includes(APPLET_TAG);

/** An applet of the vault that opens records: its id, its name and what it opens. */
export interface OpeningApplet {
  id: string;
  name: string;
  opens: Opens[];
}
/** The applets among `records` that the app would run and that open something: read once per call, for every record
 *  the call wrote. */
export function openingApplets(records: readonly LinkedRecord[]): OpeningApplet[] {
  const out: OpeningApplet[] = [];
  for (const r of records) {
    if (!r.id || !isApplet(r) || appletProblems(r).length) continue;
    const opens = opensOf(r);
    // the name passed appletProblems (one line, 40 characters at most); the reply shows it to an AI, so one with
    // anything invisible in it is left out, as the app refuses it
    const name = String((r.metadata!.applet as { name: string }).name);
    if (opens.length && !HIDDEN.test(name)) out.push({ id: r.id, name: name.trim(), opens });
  }
  return out;
}

export interface RecordLinks {
  /** The record in the app; for an applet record, the applet itself. */
  link: string;
  /** The applets of this vault that open this kind of record, each with the record's address in it. */
  open_in?: { applet: string; link: string }[];
}

/** Most `open_in` entries a reply carries. */
export const MAX_OPEN_IN = 3;

/**
 * The links a write's reply carries for `record`. `applets` are the vault's applets the caller may see
 * ({@link openingApplets}); one is named only when its `opens` claims the record.
 */
export function linksFor(a: AppAddress, record: LinkedRecord, applets: readonly OpeningApplet[] = []): RecordLinks {
  if (isApplet(record)) return { link: appletLink(a, record.id) };
  const open_in: { applet: string; link: string }[] = [];
  for (const applet of applets) {
    if (open_in.length >= MAX_OPEN_IN) break;
    if (applet.id === record.id) continue;
    const c = claim(applet.opens, record);
    if (c) open_in.push({ applet: applet.name, link: recordInAppletLink(a, applet.id, record.id, c.screen) });
  }
  return { link: recordLink(a, record.id), ...(open_in.length ? { open_in } : {}) };
}

/**
 * What `vault-info` says of the app, beside the vault's other coordinates: its address and the address of any record,
 * so an AI can also link a record it only read. With no web app, `app` is null and nothing else is said. (Not in the
 * connect-time brief: its budget has no room, and a write's reply already carries the ready link.)
 */
export function appCoordinates(a: AppAddress | null): { app: string | null; record_link?: string } {
  return a ? { app: a.origin, record_link: recordLinkTemplate(a) } : { app: null };
}

/** The one sentence the skills and the write tools carry. */
export const GIVE_THE_LINK = "After creating or changing an applet or record, give the person its link (the reply's `link`).";
