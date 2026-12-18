// safety/hub-unreachable (T-1003): when a vault can't read its hub's keys (or revocation list), a hub token can't be
// checked either way. The vault answers 503 with Retry-After and a machine-readable reason, so a client retries
// instead of signing in again; it never lets the request through. Before, this was a 401 that looked like a bad token.
//   - a standalone `parachute-vault serve` whose PARACHUTE_HUB_JWKS_ORIGIN answers 503: a hub-shaped token gets 503,
//     Retry-After, error_type jwks_unavailable and retryable true, and no WWW-Authenticate challenge;
//   - a bearer that isn't a JWT at all is still a plain 401 (no hub needed to refuse it).
import { describe, expect, test } from "bun:test";
import { allowOrigins, cli, freePort, newHome, safeFetch, start, until } from "../candidate-lib.ts";

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");

describe("safety/hub-unreachable", () => {
  test("a vault that can't reach its hub's keys answers a hub token 503 with Retry-After, never 200 or 401", async () => {
    const home = newHome("hubdown");
    expect((await cli(home, ["create", "hd", "--no-mirror", "--json"], { vault: true })).code).toBe(0);
    const hits: string[] = [];
    const trap = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (req: Request) => {
        hits.push(new URL(req.url).pathname);
        return new Response("down", { status: 503 });
      },
    });
    const port = await freePort();
    const vault = `http://127.0.0.1:${port}`;
    const issuer = `http://127.0.0.1:${await freePort([port])}`;
    allowOrigins(vault);
    const s = start(home, ["serve"], {
      vault: true,
      env: { PORT: String(port), EMBEDDINGS_ENABLED: "false", PARACHUTE_HUB_ORIGIN: issuer, PARACHUTE_HUB_JWKS_ORIGIN: `http://127.0.0.1:${trap.port}` },
    });
    try {
      expect(await until(async () => (await safeFetch(`${vault}/health`)).status === 200, 30_000)).toBe(true);
      // Shaped like the hub's tokens; its signature can't be checked without the hub's keys, which is the point.
      const now = Math.floor(Date.now() / 1000);
      const token = [
        b64({ alg: "RS256", typ: "JWT", kid: "made-up" }),
        b64({ iss: issuer, sub: "someone", aud: "vault.hd", scope: "vault:hd:read", jti: "made-up-jti", iat: now, exp: now + 600 }),
        "c2lnbmF0dXJl",
      ].join(".");
      const r = await safeFetch(`${vault}/vault/hd/api/notes?limit=1`, { headers: { authorization: `Bearer ${token}` } });
      const body = (await r.json().catch(() => null)) as any;
      expect({ status: r.status, retryAfter: r.headers.get("retry-after"), challenge: r.headers.get("www-authenticate") }).toEqual({
        status: 503,
        retryAfter: "1",
        challenge: null,
      });
      expect({ error_type: body?.error_type, retryable: body?.retryable }).toEqual({ error_type: "jwks_unavailable", retryable: true });
      expect(hits).toContain("/.well-known/jwks.json");

      const plain = await safeFetch(`${vault}/vault/hd/api/notes?limit=1`, { headers: { authorization: "Bearer not-a-jwt" } });
      expect(plain.status).toBe(401);
    } finally {
      await s.stop();
      trap.stop(true);
    }
  }, 90_000);
});
