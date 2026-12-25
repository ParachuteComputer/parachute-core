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
import { HIDDEN, opensOf, type Opens } from "./applet-opens.js";

export { reservedType } from "./applet-opens.js";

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

/** A type and its subtypes, at any depth (tag-hierarchy.ts `getTagDescendants`). */
export type SubtypesOf = (type: string) => ReadonlySet<string>;
const itself: SubtypesOf = (type) => new Set([type]);

/** The claim rule: the record carries the type, a subtype of it, or a tag beneath it, and sits strictly inside the
 *  folder (its extension is no part of its path here: a record's `path` has none). */
function claim(opens: readonly Opens[], r: LinkedRecord, subtypesOf: SubtypesOf): Opens | null {
  const path = r.path ?? "";
  const plain = !!path && !/[\u0000-\u001f\\]/.test(path) && !path.split("/").some((p) => p === "." || p === ".." || p === "");
  return opens.find((o) => {
    if (!plain || !path.startsWith(o.path) || path.length <= o.path.length) return false;
    const kinds = subtypesOf(o.type);
    return (r.tags ?? []).some((t) => kinds.has(t) || t.startsWith(`${o.type}/`));
  }) ?? null;
}

const isApplet = (r: AppletRecordLike) => (r.tags ?? []).some((t) => t === APPLET_TAG);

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
    const name = String((r.metadata as { name: string }).name);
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
 * ({@link openingApplets}); one is named only when its `opens` claims the record. `subtypesOf` is the vault's type
 * hierarchy; without it a type claims only itself.
 */
export function linksFor(a: AppAddress, record: LinkedRecord, applets: readonly OpeningApplet[] = [], subtypesOf: SubtypesOf = itself): RecordLinks {
  if (isApplet(record)) return { link: appletLink(a, record.id) };
  const open_in: { applet: string; link: string }[] = [];
  for (const applet of applets) {
    if (open_in.length >= MAX_OPEN_IN) break;
    if (applet.id === record.id) continue;
    const c = claim(applet.opens, record, subtypesOf);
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
