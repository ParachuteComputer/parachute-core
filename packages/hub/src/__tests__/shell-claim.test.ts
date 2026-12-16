import { describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { decodeJwt } from "jose";
import { openHubDb } from "../hub-db.ts";
import { rotateSigningKey } from "../signing-keys.ts";
import { registerClient } from "../clients.ts";
import { signAccessToken } from "../jwt-sign.ts";
import { scopedBuiltinProblem } from "../permissions-claim.ts";

function makeHubDb(): Database {
  const db = openHubDb(":memory:");
  rotateSigningKey(db);
  return db;
}

describe("T-643 Phase 2: Box Hub shell claim & built-in scoping guard", () => {
  test("stamps top-level shell: true ONLY for reserved first-party shell clients and same_hub=1 clients", async () => {
    const db = makeHubDb();
    const issuer = "http://127.0.0.1:1939";

    // 1. Reserved pre-registered first-party client `parachute-app` gets shell: true
    const appTok = await signAccessToken(db, {
      sub: "user-1",
      scopes: ["vault:home:read", "vault:home:write"],
      audience: "vault.home",
      clientId: "parachute-app",
      issuer,
    });
    expect(decodeJwt(appTok.token).shell).toBe(true);

    // 2. Operator-registered same_hub=1 client gets shell: true
    const firstParty = registerClient(db, {
      redirectUris: ["http://127.0.0.1:1939/cb"],
      clientName: "Parachute",
      sameHub: true,
    });
    const fpTok = await signAccessToken(db, {
      sub: "user-1",
      scopes: ["vault:home:write"],
      audience: "vault.home",
      clientId: firstParty.client.clientId,
      issuer,
    });
    expect(decodeJwt(fpTok.token).shell).toBe(true);

    // 3. Public DCR client (even claiming client_name="Parachute" + loopback redirect) NEVER gets shell: true
    const strangerDcr = registerClient(db, {
      redirectUris: ["http://127.0.0.1:43210/cb"],
      clientName: "Parachute",
      sameHub: false,
    });
    const dcrTok = await signAccessToken(db, {
      sub: "user-1",
      scopes: ["vault:home:write"],
      audience: "vault.home",
      clientId: strangerDcr.client.clientId,
      issuer,
      extraClaims: { shell: true }, // caller-supplied spoof MUST be stripped!
    });
    expect(decodeJwt(dcrTok.token).shell).toBeUndefined();

    // 4. Scoped token or grant token NEVER gets shell: true even with reserved clientId
    const scopedTok = await signAccessToken(db, {
      sub: "user-1",
      scopes: ["vault:home:write"],
      audience: "vault.home",
      clientId: "parachute-app",
      issuer,
      extraClaims: { permissions: { scoped_tags: ["book"] } },
    });
    expect(decodeJwt(scopedTok.token).shell).toBeUndefined();
  });

  test("refuses minting scoped_tags naming root parachute or shell/trust built-ins; allows builder/open built-ins", async () => {
    const db = makeHubDb();
    const issuer = "http://127.0.0.1:1939";

    expect(scopedBuiltinProblem({ scoped_tags: ["parachute"] })).not.toBeNull();
    expect(scopedBuiltinProblem({ scoped_tags: ["parachute/settings"] })).not.toBeNull();
    expect(scopedBuiltinProblem({ scoped_tags: ["parachute/approval"] })).not.toBeNull();
    expect(scopedBuiltinProblem({ scoped_tags: ["parachute-settings"] })).not.toBeNull();
    expect(scopedBuiltinProblem({ scoped_tags: ["parachute/applet"] })).toBeNull();
    expect(scopedBuiltinProblem({ scoped_tags: ["parachute/view"] })).toBeNull();

    await expect(
      signAccessToken(db, {
        sub: "user-1",
        scopes: ["vault:home:read"],
        audience: "vault.home",
        clientId: "parachute-hub",
        issuer,
        extraClaims: { permissions: { scoped_tags: ["parachute"] } },
      }),
    ).rejects.toThrow(/parachute/);

    await expect(
      signAccessToken(db, {
        sub: "user-1",
        scopes: ["vault:home:read"],
        audience: "vault.home",
        clientId: "parachute-hub",
        issuer,
        extraClaims: { permissions: { scoped_tags: ["parachute/settings"] } },
      }),
    ).rejects.toThrow(/parachute\/settings/);
  });
});
