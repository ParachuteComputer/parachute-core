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
 * A write's reply carries them ready (`link`, `open_in`), so an AI never builds one. With no app address there is
 * no link at all: an address that would not open is worse than none. Pure; no store.
 */
import { APPLET_TAG, appletProblems, type AppletRecordLike } from "./applet-record.ts";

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
/** The address of any record, for the brief: an AI that only read a record can still link it. */
export const recordLinkTemplate = (a: AppAddress) => `${base(a)}/n/<id>`;

export interface LinkedRecord extends AppletRecordLike {
  id: string;
  path?: string | null;
}

/** One entry of an applet's `opens` (the app's src/applet/opens.ts): notes with the type, under the folder. */
interface Opens {
  type: string;
  path: string;
  screen?: string;
}
const SCREEN = /^[a-z0-9][a-z0-9_-]{0,39}$/;
function opensOf(applet: LinkedRecord): Opens[] {
  const raw = applet.metadata?.opens;
  if (!Array.isArray(raw) || raw.length > 8) return [];
  const out: Opens[] = [];
  for (const e of raw) {
    if (!e || typeof e !== "object" || typeof (e as Opens).type !== "string" || typeof (e as Opens).path !== "string") return [];
    const { type, path, screen } = e as Opens;
    if (!type || type === "*" || !path.endsWith("/") || path.startsWith("/")) return [];
    out.push({ type, path, ...(typeof screen === "string" && SCREEN.test(screen) ? { screen } : {}) });
  }
  return out;
}
/** The app's claim rule: the record carries the type (or a tag beneath it) and sits strictly inside the folder. */
function claim(opens: Opens[], r: LinkedRecord): Opens | null {
  const path = r.path ?? "";
  const plain = !!path && !path.includes("//") && !path.split("/").some((p) => p === "." || p === ".." || p === "");
  return opens.find((o) => plain && path.startsWith(o.path) && path.length > o.path.length && (r.tags ?? []).some((t) => t === o.type || t.startsWith(`${o.type}/`))) ?? null;
}

const isApplet = (r: AppletRecordLike) => (r.tags ?? []).includes(APPLET_TAG);
const nameOf = (applet: LinkedRecord): string => {
  const name = (applet.metadata?.applet as { name?: unknown } | undefined)?.name;
  return typeof name === "string" && name.trim() ? name.trim().slice(0, 40) : (applet.path ?? applet.id);
};

export interface RecordLinks {
  /** The record in the app; for an applet record, the applet itself. */
  link: string;
  /** The applets of this vault that open this kind of record, each with the record's address in it. */
  open_in?: { applet: string; link: string }[];
}

/** Most `open_in` entries a reply carries. */
export const MAX_OPEN_IN = 3;

/**
 * The links a write's reply carries for `record`. `applets` are the vault's applet records the caller may see; only
 * one the app would run (no {@link appletProblems}) and whose `opens` claims the record is named.
 */
export function linksFor(a: AppAddress, record: LinkedRecord, applets: readonly LinkedRecord[] = []): RecordLinks {
  if (isApplet(record)) return { link: appletLink(a, record.id) };
  const open_in: { applet: string; link: string }[] = [];
  for (const applet of applets) {
    if (open_in.length >= MAX_OPEN_IN) break;
    if (applet.id === record.id || !isApplet(applet) || appletProblems(applet).length) continue;
    const c = claim(opensOf(applet), record);
    if (c) open_in.push({ applet: nameOf(applet), link: recordInAppletLink(a, applet.id, record.id, c.screen) });
  }
  return { link: recordLink(a, record.id), ...(open_in.length ? { open_in } : {}) };
}

/** The brief's lines about the app (vault-projection.ts), with an address and without. */
export function appBriefLine(a: AppAddress | null): string {
  return a
    ? `- Parachute app: \`${a.origin}\`. A record opens at \`${recordLinkTemplate(a)}\`. A write's reply has its \`link\`: give it to the person.`
    : "- No web app here: after a write, tell the person its path; it opens in their Parachute app.";
}

/** The one sentence the skills and the write tools carry. */
export const GIVE_THE_LINK = "After creating or changing an applet or record, give the person its link (the reply's `link`).";
