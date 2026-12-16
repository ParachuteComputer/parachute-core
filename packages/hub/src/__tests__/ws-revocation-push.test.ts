/**
 * Tests for P1-7 immediate same-box revocation push from the hub:
 *   1. HTTP revocation (`POST /api/auth/revoke-token`) invokes both the
 *      in-process `onTokensRevoked` hook AND pushes `POST /internal/revocations`
 *      with a hub-signed push-only bearer to local upstream vaults
 *      listed in `services.json` (and awaits completion before responding 200).
 *   2. User password reset / user deletion (`users.ts`) also emit revoked jtis
 *      through `onTokensRevoked`.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openHubDb } from "../hub-db.ts";
import { hubFetch } from "../hub-server.ts";
import {
  onTokensRevoked,
  recordTokenMint,
  revokeTokenByJti,
  signAccessToken,
  validateAccessToken,
} from "../jwt-sign.ts";
import { writeManifest } from "../services-manifest.ts";
import { notifyLocalVaultsOfRevocation } from "../vault-revocation-push.ts";
import { createUser, deleteUser, resetUserPassword } from "../users.ts";

describe("P1-7: hub immediate same-box revocation push", () => {
  test("POST /api/auth/revoke-token pushes POST /internal/revocations to local upstream vault with a hub-signed push-only bearer BEFORE returning 200", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pcli-revoke-push-"));
    const db = openHubDb(join(dir, "hub.db"));
    const manifestPath = join(dir, "services.json");
    const received: Array<{ jtis: string[]; bearer: string }> = [];
    const mockVault = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const u = new URL(req.url);
        if (u.pathname === "/internal/revocations" && req.method === "POST") {
          const auth = req.headers.get("authorization") ?? "";
          const bearer = auth.replace(/^Bearer\s+/i, "");
          const body = (await req.json()) as { jtis: string[] };
          received.push({ jtis: body.jtis, bearer });
          return Response.json({ ok: true, revoked: body.jtis.length, closed: 1 });
        }
        return new Response("not found", { status: 404 });
      },
    });
    const inProcessReceived: string[][] = [];
    try {
      const owner = await createUser(db, "alice", "SecretPass123!", { passwordChanged: true });
      const issuer = "http://127.0.0.1:1939";
      writeManifest(
        {
          services: [
            {
              name: "parachute-vault",
              port: mockVault.port as number,
              paths: ["/vault/demo"],
              health: "/health",
              version: "0.9.1",
              websocket: true,
            },
          ],
        },
        manifestPath,
      );

      const adminTok = await signAccessToken(db, {
        sub: owner.id,
        clientId: "operator",
        scopes: ["parachute:host:auth", "parachute:host:admin"],
        issuer,
        audience: issuer,
      });
      const keyTok = await signAccessToken(db, {
        sub: owner.id,
        clientId: "cli",
        scopes: ["vault:demo:read"],
        issuer,
        audience: "vault.demo",
      });
      recordTokenMint(db, {
        jti: keyTok.jti,
        subject: owner.username,
        userId: owner.id,
        clientId: "cli",
        scopes: ["vault:demo:read"],
        expiresAt: keyTok.expiresAt,
        createdVia: "cli_mint",
      });

      const fetcher = hubFetch(dir, {
        getDb: () => db,
        manifestPath,
        issuer,
        onTokensRevoked: (jtis) => {
          inProcessReceived.push([...jtis]);
        },
      });

      const res = await fetcher(
        new Request(`${issuer}/api/auth/revoke-token`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${adminTok.token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ jti: keyTok.jti }),
        }),
      );
      expect(res.status).toBe(200);
      // Both hooks ran and completed BEFORE the HTTP 200 returned.
      expect(inProcessReceived).toEqual([[keyTok.jti]]);
      expect(received.length).toBe(1);
      expect(received[0]!.jtis).toEqual([keyTok.jti]);

      // The bearer presented to /internal/revocations is a real hub-signed JWT carrying the push scope and nothing
      // else, so whatever holds that port can't use it on the hub: an admin route refuses it.
      const validated = await validateAccessToken(db, received[0]!.bearer, issuer);
      expect(String(validated.payload.scope ?? "").split(/\s+/)).toEqual(["parachute:revocations:push"]);
      const reuse = await fetcher(
        new Request(`${issuer}/api/auth/revoke-token`, {
          method: "POST",
          headers: { authorization: `Bearer ${received[0]!.bearer}`, "content-type": "application/json" },
          body: JSON.stringify({ jti: adminTok.jti }),
        }),
      );
      expect(reuse.status).toBe(403);
    } finally {
      mockVault.stop(true);
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a vault that calls back into the hub while answering the push (JWKS) is not stuck behind the revoke", async () => {
    // A separate-process vault checks the push's bearer with validateHubJwt, which fetches the hub's JWKS when its
    // cache is cold. The hub must answer that while the revoke request is still waiting for its push; a process-wide
    // flush made every request (JWKS too) wait for the push, so the push timed out and no socket closed.
    const dir = mkdtempSync(join(tmpdir(), "pcli-revoke-callback-"));
    const db = openHubDb(join(dir, "hub.db"));
    const manifestPath = join(dir, "services.json");
    const callbacks: number[] = [];
    let hubOrigin = "";
    const vault = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        if (new URL(req.url).pathname !== "/internal/revocations") return new Response("not found", { status: 404 });
        const jwks = await fetch(`${hubOrigin}/.well-known/jwks.json`, { signal: AbortSignal.timeout(3_000) });
        callbacks.push(jwks.status);
        return Response.json({ ok: true });
      },
    });
    let hub: ReturnType<typeof Bun.serve> | undefined;
    try {
      writeManifest(
        {
          services: [
            { name: "parachute-vault", port: vault.port as number, paths: ["/vault/demo"], health: "/health", version: "0.9.1" },
          ],
        },
        manifestPath,
      );
      const owner = await createUser(db, "carol", "SecretPass123!", { passwordChanged: true });
      let fetcher: ReturnType<typeof hubFetch> | undefined;
      hub = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req, srv) => fetcher!(req, srv) });
      hubOrigin = `http://127.0.0.1:${hub.port}`;
      fetcher = hubFetch(dir, { getDb: () => db, manifestPath, issuer: hubOrigin });
      const adminTok = await signAccessToken(db, {
        sub: owner.id,
        clientId: "operator",
        scopes: ["parachute:host:auth", "parachute:host:admin"],
        issuer: hubOrigin,
        audience: hubOrigin,
      });
      const keyTok = await signAccessToken(db, {
        sub: owner.id,
        clientId: "cli",
        scopes: ["vault:demo:read"],
        issuer: hubOrigin,
        audience: "vault.demo",
      });
      recordTokenMint(db, {
        jti: keyTok.jti,
        subject: owner.username,
        userId: owner.id,
        clientId: "cli",
        scopes: ["vault:demo:read"],
        expiresAt: keyTok.expiresAt,
        createdVia: "cli_mint",
      });

      const t0 = Date.now();
      const res = await fetch(`${hubOrigin}/api/auth/revoke-token`, {
        method: "POST",
        headers: { authorization: `Bearer ${adminTok.token}`, "content-type": "application/json" },
        body: JSON.stringify({ jti: keyTok.jti }),
      });
      expect(res.status).toBe(200);
      // The vault's JWKS call came back 200 and the push finished well inside the push timeout (1.5 s).
      expect(callbacks).toEqual([200]);
      expect(Date.now() - t0).toBeLessThan(1_000);
    } finally {
      hub?.stop(true);
      vault.stop(true);
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("more jtis than one body takes (a password reset of a busy user) go out in batches the vault accepts", async () => {
    const batches: number[] = [];
    const vault = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const { jtis } = (await req.json()) as { jtis: string[] };
        // The vault's own limit (start-vault.ts /internal/revocations).
        if (jtis.length > 1000) return Response.json({ error: "invalid_request" }, { status: 400 });
        batches.push(jtis.length);
        return Response.json({ ok: true });
      },
    });
    try {
      const jtis = Array.from({ length: 2500 }, (_, i) => `jti-${i}`);
      await notifyLocalVaultsOfRevocation({ jtis, ports: [vault.port as number], getBearer: async () => "t" });
      expect(batches.sort((a, b) => b - a)).toEqual([1000, 1000, 500]);
    } finally {
      vault.stop(true);
    }
  });

  test("a revoke inside a transaction that rolls back closes nothing; one that commits notifies after the commit", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pcli-revoke-tx-"));
    const db = openHubDb(join(dir, "hub.db"));
    try {
      const owner = await createUser(db, "dave", "SecretPass123!", { passwordChanged: true });
      const mint = async () => {
        const t = await signAccessToken(db, {
          sub: owner.id,
          clientId: "cli",
          scopes: ["vault:demo:read"],
          issuer: "http://127.0.0.1:1939",
          audience: "vault.demo",
        });
        recordTokenMint(db, {
          jti: t.jti,
          subject: owner.username,
          userId: owner.id,
          clientId: "cli",
          scopes: ["vault:demo:read"],
          expiresAt: t.expiresAt,
          createdVia: "cli_mint",
        });
        return t.jti;
      };
      const kept = await mint();
      const revoked = await mint();
      const heard: string[][] = [];
      onTokensRevoked(db, (jtis) => {
        heard.push([...jtis]);
      });

      expect(() =>
        db.transaction(() => {
          revokeTokenByJti(db, kept, new Date());
          throw new Error("a later step of the same change failed");
        })(),
      ).toThrow();
      db.transaction(() => {
        revokeTokenByJti(db, revoked, new Date());
        expect(heard).toEqual([]); // not while the transaction is open
      })();
      await Promise.resolve();
      expect(heard).toEqual([[revoked]]);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a push that fails outside any request (no scope to wait on it) is still handled: no unhandled rejection", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pcli-revoke-reject-"));
    const db = openHubDb(join(dir, "hub.db"));
    const unhandled: unknown[] = [];
    const onUnhandled = (err: unknown) => unhandled.push(err);
    process.on("unhandledRejection", onUnhandled);
    try {
      const owner = await createUser(db, "erin", "SecretPass123!", { passwordChanged: true });
      const t = await signAccessToken(db, {
        sub: owner.id,
        clientId: "cli",
        scopes: ["vault:demo:read"],
        issuer: "http://127.0.0.1:1939",
        audience: "vault.demo",
      });
      recordTokenMint(db, {
        jti: t.jti,
        subject: owner.username,
        userId: owner.id,
        clientId: "cli",
        scopes: ["vault:demo:read"],
        expiresAt: t.expiresAt,
        createdVia: "cli_mint",
      });
      onTokensRevoked(db, async () => {
        throw new Error("vault push failed");
      });
      expect(revokeTokenByJti(db, t.jti, new Date())).toBe(true);
      await Bun.sleep(20);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("resetUserPassword and deleteUser emit every revoked jti through onTokensRevoked", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pcli-revoke-users-"));
    const db = openHubDb(join(dir, "hub.db"));
    try {
      const admin = await createUser(db, "owner", "SecretPass123!", { passwordChanged: true });
      const friend = await createUser(db, "friend", "FriendPass123!", {
        allowMulti: true,
        passwordChanged: true,
      });
      const events: string[][] = [];
      onTokensRevoked(db, (jtis) => {
        events.push([...jtis]);
      });

      const t1 = await signAccessToken(db, {
        sub: friend.id,
        clientId: "cli",
        scopes: ["vault:demo:read"],
        issuer: "http://127.0.0.1:1939",
        audience: "vault.demo",
      });
      recordTokenMint(db, {
        jti: t1.jti,
        subject: friend.username,
        userId: friend.id,
        clientId: "cli",
        scopes: ["vault:demo:read"],
        expiresAt: t1.expiresAt,
        createdVia: "cli_mint",
      });
      expect(await resetUserPassword(db, friend.id, "NewFriendPass456!")).toBe(true);
      expect(events).toEqual([[t1.jti]]);

      const t2 = await signAccessToken(db, {
        sub: friend.id,
        clientId: "cli",
        scopes: ["vault:demo:read"],
        issuer: "http://127.0.0.1:1939",
        audience: "vault.demo",
      });
      recordTokenMint(db, {
        jti: t2.jti,
        subject: friend.username,
        userId: friend.id,
        clientId: "cli",
        scopes: ["vault:demo:read"],
        expiresAt: t2.expiresAt,
        createdVia: "cli_mint",
      });
      expect(admin.id).not.toBe(friend.id);
      expect(deleteUser(db, friend.id)).toBe(true);
      expect(events).toEqual([[t1.jti], [t2.jti]]);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
