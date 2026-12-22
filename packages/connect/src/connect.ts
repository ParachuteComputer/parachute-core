// connect(): the app's one entry point. Signing in (§5.3), restoring, and the session.
import { discover, doorOrigin, type Door, type DoorMetadata } from "./door.ts";
import { ConnectError } from "./errors.ts";
import type { LockManagerLike } from "./lock.ts";
import { randomToken, s256 } from "./pkce.ts";
import { Session, type ConflictHandler, type WebSocketLike } from "./session.ts";
import { indexedDbCache, memoryCache, MemoryKV, readJSON, writeJSON, type CacheFactory, type KV } from "./storage.ts";
import { claimsOf, TokenKeeper, who, type Grant } from "./tokens.ts";

export interface ConnectOptions {
  /** The app's manifest URL, e.g. https://natal.example/.well-known/parachute-app.json. Its origin is the app's. */
  app: string;
  /** The name the person sees at their door. Default: the app's host. */
  name?: string;
  /** Where the door sends the person back. Default: this page, without its query or fragment. */
  redirectUri?: string;
  /** The door offered first in the sheet (one tap). */
  defaultDoor?: string;
  /** What to ask for. Default: read and write on the vault the person picks. */
  scope?: string;
  /** Web Storage-shaped stores. Default: sessionStorage and localStorage, else in memory. */
  storage?: { session?: KV; local?: KV };
  fetch?: typeof fetch;
  WebSocket?: new (url: string) => WebSocketLike;
  /** The record cache: an IDBFactory, or a CacheFactory (e.g. `memoryCache`). Default: indexedDB, else memory. */
  idb?: IDBFactory | CacheFactory;
  /** Web Locks, for one token refresh and one outbox flush at a time across the app's tabs. Default:
   *  navigator.locks, else an in-page queue (tabs then don't coordinate). `null` forces the queue. */
  locks?: LockManagerLike | null;
  /** Go to the door's sign-in page. Default: location.assign. */
  navigate?: (url: string) => void;
  /** Two edits to the same field: decide what to keep. Default: the vault's value wins. */
  onConflict?: ConflictHandler;
  /** Ask the person which door, when signIn() isn't given one: e.g. `showDoorSheet` (a small dialog). Default: the
   *  app's default door, else the last one used. */
  pickDoor?: (choices: { label: string; door: string }[]) => Promise<string | null>;
}

interface Pending {
  state: string;
  verifier: string;
  issuer: string;
  door: string;
  clientId: string;
  redirectUri: string;
  tokenEndpoint: string;
  revocationEndpoint?: string;
  issParam: boolean;
}

interface Registration {
  clientId: string;
  redirectUri: string;
}

const g = globalThis as unknown as {
  location?: Location;
  sessionStorage?: Storage;
  localStorage?: Storage;
  indexedDB?: IDBFactory;
  history?: History;
};

export interface Connector {
  /** Pick a door (the sheet, unless `door` is given), then go to it to sign in. Resolves with the URL it opened. */
  signIn(opts?: { door?: string; scope?: string }): Promise<string>;
  /** On load: finish a sign-in this page was sent back from, or restore the last one. Null when signed out. */
  resume(callbackUrl?: string): Promise<Session | null>;
  /** The doors to offer: the app's default and the last one this browser used. */
  doorChoices(): { label: string; door: string }[];
  /** Look a door up (both documents), without signing in. */
  discover(door: string): Promise<Door>;
}

export function connect(opts: ConnectOptions): Connector {
  const appUrl = new URL(opts.app);
  const f = opts.fetch ?? globalThis.fetch.bind(globalThis);
  const session = opts.storage?.session ?? g.sessionStorage ?? new MemoryKV();
  const local = opts.storage?.local ?? g.localStorage ?? new MemoryKV();
  const k = (s: string) => `parachute-connect:${appUrl.href}:${s}`;
  const name = opts.name ?? appUrl.hostname;
  const redirectUri = () => {
    if (opts.redirectUri) return opts.redirectUri;
    if (!g.location) throw new ConnectError("no_redirect", "connect(): pass redirectUri outside a browser");
    return g.location.origin + g.location.pathname;
  };
  const cache: CacheFactory =
    typeof opts.idb === "function" ? opts.idb : opts.idb ? indexedDbCache(opts.idb) : g.indexedDB ? indexedDbCache(g.indexedDB) : memoryCache;
  let live: Session | null = null;
  // A door that no longer knows this app's registration (refused, or the hub was reset): register afresh next time.
  const forget = (why: string, issuer?: string) => {
    const regs = readJSON<Record<string, Registration>>(local, k("clients"));
    if (!regs || !issuer || !/^(invalid_client|unauthorized_client)$/.test(why)) return;
    delete regs[issuer];
    writeJSON(local, k("clients"), regs);
  };
  // A session per sign-in, each with its own keeper: an old session ending can't touch a newer one.
  const open = (grant?: Grant): Session => {
    // Signing in again as the same person, to the same vault address, keeps the session going with fresh tokens.
    const mine = live && !live.ended ? live.keeper.own : null;
    if (live && grant && mine && who(mine) === who(grant) && mine.vaultUrl === grant.vaultUrl && mine.door === grant.door) {
      live.keeper.save(grant);
      void live.flush().catch(() => {});
      return live;
    }
    // Another sign-in: the session it replaces ends for good (its tokens stay: they are the new session's now).
    live?.keeper.end("replaced", true);
    live?.close();
    const keeper = new TokenKeeper(local, k("grant"), f, opts.locks);
    keeper.onEnded((why, ended) => forget(why, ended?.issuer));
    if (grant) keeper.save(grant);
    live = new Session({ keeper, locks: opts.locks, fetch: f, WebSocket: opts.WebSocket, cache, onConflict: opts.onConflict });
    // Send what an earlier visit, or a session this one replaces, left queued.
    void live.flush().catch(() => {});
    return live;
  };

  async function client(door: Door, redirect: string, fresh: boolean): Promise<string> {
    // Slice 4: the manifest URL is the client id; nothing to register.
    if (door.metadata.client_id_metadata_document_supported && appUrl.protocol === "https:") return appUrl.href;
    const regs = readJSON<Record<string, Registration>>(local, k("clients")) ?? {};
    const known = regs[door.metadata.issuer];
    if (known && known.redirectUri === redirect && !fresh) return known.clientId;
    if (!door.metadata.registration_endpoint) throw new ConnectError("no_registration", `${door.url} takes no app registrations`);
    const r = await f(door.metadata.registration_endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: name,
        client_uri: appUrl.origin,
        redirect_uris: [redirect],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
      }),
    });
    const body = (await r.json().catch(() => ({}))) as Record<string, unknown>;
    if (!r.ok || typeof body.client_id !== "string") {
      throw new ConnectError("registration_refused", `${door.url} refused the app's registration (${r.status})`, r.status, body);
    }
    regs[door.metadata.issuer] = { clientId: body.client_id, redirectUri: redirect };
    writeJSON(local, k("clients"), regs);
    return body.client_id;
  }

  function doorChoices() {
    const out: { label: string; door: string }[] = [];
    const last = local.getItem(k("door"));
    if (opts.defaultDoor) out.push({ label: new URL(doorOrigin(opts.defaultDoor)).host, door: doorOrigin(opts.defaultDoor) });
    if (last && !out.some((c) => c.door === last)) out.push({ label: new URL(last).host, door: last });
    return out;
  }

  async function signIn(o: { door?: string; scope?: string } = {}): Promise<string> {
    let choice = o.door;
    if (!choice) {
      const choices = doorChoices();
      choice = (opts.pickDoor ? await opts.pickDoor(choices) : choices[0]?.door) ?? undefined;
      if (!choice) throw new ConnectError("no_door", "No Parachute chosen");
    }
    const door = await discover(choice, f);
    const redirect = redirectUri();
    // The last sign-in at this door never came back (the person left the door's page, which is all a door that forgot
    // this app's registration can show: it can't redirect to an address it doesn't know). Register afresh.
    const abandoned = readJSON<Pending>(session, k("pending"))?.issuer === door.metadata.issuer;
    const clientId = await client(door, redirect, abandoned);
    const verifier = randomToken(32);
    const state = randomToken(16);
    const m: DoorMetadata = door.metadata;
    const pending: Pending = {
      state,
      verifier,
      issuer: m.issuer,
      door: door.url,
      clientId,
      redirectUri: redirect,
      tokenEndpoint: m.token_endpoint,
      revocationEndpoint: m.revocation_endpoint,
      issParam: !!m.authorization_response_iss_parameter_supported,
    };
    writeJSON(session, k("pending"), pending);
    local.setItem(k("door"), door.url);
    const url = new URL(m.authorization_endpoint);
    url.search = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: redirect,
      scope: o.scope ?? opts.scope ?? "vault:read vault:write",
      state,
      code_challenge: await s256(verifier),
      code_challenge_method: "S256",
    }).toString();
    const nav = opts.navigate ?? (g.location ? (u: string) => g.location!.assign(u) : null);
    nav?.(url.href);
    return url.href;
  }

  async function finish(back: URL, p: Pending): Promise<Session> {
    session.removeItem(k("pending"));
    const q = back.searchParams;
    // The reply must be to this sign-in (state), and, where the door says (RFC 9207), from the door asked (iss).
    if (q.get("state") !== p.state) throw new ConnectError("state_mismatch", "This sign-in reply isn't the one this page started");
    const iss = q.get("iss");
    if (iss !== null ? iss !== p.issuer : p.issParam) throw new ConnectError("iss_mismatch", `The reply came from ${iss ?? "an unnamed door"}, not ${p.issuer}`);
    if (q.get("error")) throw new ConnectError(q.get("error")!, q.get("error_description") ?? `The door said ${q.get("error")}`);
    const code = q.get("code");
    if (!code) throw new ConnectError("no_code", "The sign-in reply has no code");
    let r: Response;
    try {
      r = await f(p.tokenEndpoint, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "authorization_code", code, client_id: p.clientId, redirect_uri: p.redirectUri, code_verifier: p.verifier }),
      });
    } catch (e) {
      throw new ConnectError("unreachable", `Couldn't reach ${p.door}: ${(e as Error).message}`);
    }
    const body = (await r.json().catch(() => ({}))) as Record<string, any>;
    if (!r.ok || typeof body.access_token !== "string") {
      forget(String(body.error), p.issuer);
      throw new ConnectError(String(body.error ?? "token_refused"), `${p.door} refused the code (${r.status})`, r.status, body);
    }
    // Where the vault is: services["vault:<name>"], else services.vault (hub oauth-handlers: the token reply).
    const vault: string | undefined = body.vault ?? /(?:^| )vault:([^: ]+):/.exec(body.scope ?? "")?.[1];
    const svc = body.services ?? {};
    const vaultUrl: string | undefined = (vault && svc[`vault:${vault}`]?.url) ?? svc.vault?.url;
    if (!vault || !vaultUrl) throw new ConnectError("no_vault", `${p.door} granted no vault (scope "${body.scope ?? ""}")`, r.status, { scope: body.scope });
    const grant: Grant = {
      access: body.access_token,
      refresh: body.refresh_token,
      expiresAt: Date.now() + Number(body.expires_in ?? 900) * 1000,
      scope: body.scope ?? "",
      vault,
      vaultUrl: vaultUrl.replace(/\/+$/, ""),
      issuer: p.issuer,
      door: p.door,
      clientId: p.clientId,
      tokenEndpoint: p.tokenEndpoint,
      revocationEndpoint: p.revocationEndpoint,
      sub: "",
      id: randomToken(12),
    };
    // Who signed in, to keep one cache per person. A token that doesn't say (not a JWT) gets a cache of its own.
    const sub = claimsOf(body.access_token).sub;
    grant.sub = (typeof sub === "string" && sub) || typeof sub === "number" ? String(sub) : `sign-in:${grant.id}`;
    return open(grant);
  }

  async function resume(callbackUrl?: string): Promise<Session | null> {
    const href = callbackUrl ?? g.location?.href;
    if (href) {
      const back = new URL(href);
      const p = readJSON<Pending>(session, k("pending"));
      if (p && (back.searchParams.has("code") || back.searchParams.has("error")) && back.searchParams.has("state")) {
        const s = await finish(back, p);
        // Take the code out of the address bar and history.
        if (!callbackUrl && g.history) g.history.replaceState(g.history.state, "", back.origin + back.pathname + back.hash);
        return s;
      }
    }
    if (live && !live.ended) return live;
    // The sign-in in storage: this page's own from before, or one another tab made since.
    if (readJSON<Grant>(local, k("grant"))) return open();
    return null;
  }

  return { signIn, resume, doorChoices, discover: (d) => discover(d, f) };
}
