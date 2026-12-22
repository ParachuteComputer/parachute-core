// The tokens, kept in local storage (shared by the app's tabs), and the one refresh at a time (§5.3).
import { ConnectError, EndedError } from "./errors.ts";
import { withLock, type LockManagerLike } from "./lock.ts";
import { readJSON, writeJSON, type KV } from "./storage.ts";

export interface Grant {
  access: string;
  refresh?: string;
  /** ms since epoch */
  expiresAt: number;
  scope: string;
  vault: string;
  vaultUrl: string;
  issuer: string;
  door: string;
  clientId: string;
  tokenEndpoint: string;
  revocationEndpoint?: string;
  /** Who signed in (the access token's `sub`), to keep one cache per sign-in. */
  sub: string;
  /** This sign-in, kept across renewals: a fresh sign-in, even by the same person, gets a new one. */
  id: string;
}

/** Renew this long before expiry, so a request doesn't leave with a token that dies on the way. */
const EARLY_MS = 60_000;

/** One keeper per session: it serves one sign-in, and ends when storage no longer holds it (signed out, or another
 *  tab signed in elsewhere). A later sign-in gets a new keeper, so an ended session can never come back. */
export class TokenKeeper {
  private ended: string | null = null;
  /** The sign-in this keeper serves, fixed at the first save or read. */
  private mine: Grant | null = null;
  private endedListeners = new Set<(reason: string, grant: Grant | null) => void>();

  constructor(
    private local: KV,
    private key: string,
    private f: typeof fetch,
    private locks: LockManagerLike | null | undefined,
    private now: () => number = Date.now,
  ) {}

  get grant(): Grant | null {
    return readJSON<Grant>(this.local, this.key);
  }

  save(g: Grant): void {
    if (this.mine && who(this.mine) !== who(g)) throw new Error("a keeper serves one sign-in");
    this.mine = g;
    writeJSON(this.local, this.key, g);
  }

  /** The sign-in in storage, which this keeper now serves. */
  bind(): Grant | null {
    return (this.mine ??= this.grant);
  }

  /** The sign-in this keeper serves, as last seen in storage (null before it is bound). */
  get own(): Grant | null {
    return this.mine;
  }

  /** Ended, or storage no longer holds this sign-in (see check()). */
  get isEnded(): boolean {
    return this.check() === null;
  }

  /** This keeper's sign-in as stored now (another tab may have renewed it), or null once ended. Finding storage
   *  empty or holding another sign-in ends it here, so its listeners hear of it. */
  check(): Grant | null {
    if (this.ended !== null) return null;
    const g = this.grant;
    if (!g) return this.end("signed_out", true), null;
    if (this.mine && who(g) !== who(this.mine)) return this.end("replaced", true), null;
    return (this.mine = g);
  }

  onEnded(cb: (reason: string, grant: Grant | null) => void): () => void {
    this.endedListeners.add(cb);
    if (this.ended) queueMicrotask(() => cb(this.ended!, null));
    return () => this.endedListeners.delete(cb);
  }

  /** Clear this keeper's tokens (the cache is the caller's), once, and tell everyone. `keep` leaves storage alone:
   *  the tokens there belong to another sign-in. */
  end(reason: string, keep = false): EndedError {
    if (this.ended === null) {
      this.ended = reason;
      const g = this.mine;
      // Only ever this keeper's own tokens: storage may hold a newer sign-in by now.
      const stored = this.grant;
      // This very sign-in (renewed or not), never a fresh one another tab made meanwhile, even by the same person.
      if (!keep && g && stored && (stored.id ?? stored.access) === (g.id ?? g.access)) this.local.removeItem(this.key);
      for (const cb of this.endedListeners) {
        try {
          cb(reason, g);
        } catch {}
      }
    }
    return new EndedError(this.ended);
  }

  /** A token that is good for at least another minute, renewing first if it isn't. */
  async access(): Promise<string> {
    const g = this.current();
    if (g.expiresAt - EARLY_MS > this.now() || !g.refresh) return g.access;
    return this.refresh(g.access);
  }

  /**
   * Renew, unless another tab or request already did since `stale` was handed out: under the lock, the stored
   * tokens are read again, and a newer access token is used as it is. So one refresh token is spent once.
   */
  refresh(stale: string): Promise<string> {
    return withLock(
      `${this.key}:refresh`,
      async () => {
        const g = this.current();
        if (g.access !== stale && g.expiresAt - EARLY_MS > this.now()) return g.access;
        if (!g.refresh) throw this.end("expired");
        let r: Response;
        try {
          r = await this.f(g.tokenEndpoint, form({ grant_type: "refresh_token", refresh_token: g.refresh, client_id: g.clientId }));
        } catch (e) {
          throw new ConnectError("unreachable", `Couldn't reach ${g.door} to renew access: ${(e as Error).message}`);
        }
        const body = (await r.json().catch(() => ({}))) as Record<string, unknown>;
        // A refused refresh (revoked, replayed, expired, or a client the door forgot) ends the sign-in.
        if (r.status === 400 || r.status === 401) throw this.end(String(body.error ?? "refresh_refused"));
        if (!r.ok || typeof body.access_token !== "string") {
          // Not the door's OAuth answer (a 400 or 401 is): down, busy, mid-deploy, a firewall or a captive portal.
          // Try again later; queued changes wait, as they do offline.
          throw new ConnectError("refresh_failed", `${g.door} answered ${r.status} to a refresh`, r.status, body);
        }
        // Another tab may have ended or replaced the sign-in while this one waited.
        if (this.grant?.refresh !== g.refresh) return this.current().access;
        const next: Grant = {
          ...g,
          access: body.access_token,
          refresh: typeof body.refresh_token === "string" ? body.refresh_token : g.refresh,
          expiresAt: this.now() + Number(body.expires_in ?? 900) * 1000,
          scope: typeof body.scope === "string" ? body.scope : g.scope,
        };
        this.save(next);
        return next.access;
      },
      this.locks,
    );
  }

  private current(): Grant {
    const g = this.grant;
    if (this.ended) throw new EndedError(this.ended);
    if (!g) throw this.end("signed_out");
    if (this.mine && who(g) !== who(this.mine)) throw this.end("replaced", true);
    // Follow renewals (this tab's or another's), so `own` always holds the latest tokens of this sign-in.
    return (this.mine = g);
  }
}

/** A POST to one of the door's OAuth endpoints. */
export const form = (fields: Record<string, string>): RequestInit => ({
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams(fields),
});

export const who = (g: Grant) => `${g.issuer} ${g.vault} ${g.sub}`;

/** The JSON claims of a JWT, unverified (the vault verifies; the SDK reads who signed in, and what reach() says). */
export function claimsOf(jwt: string): Record<string, unknown> {
  try {
    const p = jwt.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/");
    return JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(p), (c) => c.charCodeAt(0))));
  } catch {
    return {};
  }
}
