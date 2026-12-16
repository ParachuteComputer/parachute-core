/**
 * Hub door integration test for T-797:
 *   - Proxies `GET /vault/<v>/api` cleanly through `hubFetch` for write key, read-only key, and unauthenticated 401.
 *   - Preserves `X-Parachute-Warnings` and `Access-Control-Expose-Headers` (including on revoked-key 401s).
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hubDbPath, openHubDb } from "../hub-db.ts";
import { hubFetch } from "../hub-server.ts";
import { recordTokenMint, revokeTokenByJti, signAccessToken } from "../jwt-sign.ts";
import { rotateSigningKey } from "../signing-keys.ts";
import { createUser } from "../users.ts";

const VAULT = "trial";
const tmpDir = join(tmpdir(), `hub-vault-api-disc-${Date.now()}-${Math.random().toString(36).slice(2)}`);
mkdirSync(join(tmpDir, "vault", "data"), { recursive: true });

const prevEnv = {
  PARACHUTE_HOME: process.env.PARACHUTE_HOME,
  PARACHUTE_HUB_ORIGIN: process.env.PARACHUTE_HUB_ORIGIN,
  PARACHUTE_HUB_JWKS_ORIGIN: process.env.PARACHUTE_HUB_JWKS_ORIGIN,
  PARACHUTE_DOCS_URL: process.env.PARACHUTE_DOCS_URL,
  EMBEDDINGS_ENABLED: process.env.EMBEDDINGS_ENABLED,
};
process.env.PARACHUTE_HOME = tmpDir;
process.env.EMBEDDINGS_ENABLED = "false";
delete process.env.PARACHUTE_DOCS_URL;

const { writeVaultConfig } = await import("../../../vault/src/config.ts");
const { clearVaultStoreCache } = await import("../../../vault/src/vault-store.ts");
const { resetJwksCache, resetRevocationCache } = await import("../../../vault/src/hub-jwt.ts");
const { startVault } = await import("../../../vault/src/start-vault.ts");

let db: ReturnType<typeof openHubDb>;
let hubServer: ReturnType<typeof Bun.serve>;
let vaultHandle: Awaited<ReturnType<typeof startVault>>;
let issuer = "";
let userId = "";

beforeAll(async () => {
  db = openHubDb(hubDbPath(tmpDir));
  rotateSigningKey(db);
  const user = await createUser(db, "owner", "correct-horse-battery-staple", { passwordChanged: true });
  userId = user.id;

  const manifestPath = join(tmpDir, "services.json");
  let hubHandler: (req: Request) => Response | Promise<Response> = () => new Response("starting", { status: 503 });
  hubServer = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      return hubHandler(req);
    },
  });
  issuer = `http://127.0.0.1:${hubServer.port}`;
  process.env.PARACHUTE_HUB_ORIGIN = issuer;
  process.env.PARACHUTE_HUB_JWKS_ORIGIN = issuer;
  resetJwksCache();
  resetRevocationCache();
  clearVaultStoreCache();

  writeVaultConfig({
    name: VAULT,
    description: "Hub-proxied discovery vault",
    api_keys: [],
    created_at: new Date().toISOString(),
  });

  vaultHandle = await startVault({
    port: 0,
    hostname: "127.0.0.1",
    selfRegister: false,
    firstBoot: false,
  });

  writeFileSync(
    manifestPath,
    JSON.stringify({
      services: [
        {
          name: "parachute-vault",
          port: vaultHandle.port,
          paths: [`/vault/${VAULT}`],
          health: "/health",
          version: "0.9.1-pre.1",
        },
      ],
    }),
  );

  hubHandler = hubFetch(tmpDir, {
    getDb: () => db,
    manifestPath,
    issuer,
  });
});

afterAll(async () => {
  await vaultHandle?.stop();
  hubServer?.stop(true);
  db?.close();
  clearVaultStoreCache();
  resetJwksCache();
  resetRevocationCache();
  for (const [k, v] of Object.entries(prevEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(tmpDir, { recursive: true, force: true });
});

async function mint(level: "read" | "write"): Promise<{ token: string; jti: string }> {
  const scopes = level === "write" ? [`vault:${VAULT}:read`, `vault:${VAULT}:write`] : [`vault:${VAULT}:read`];
  const signed = await signAccessToken(db, {
    sub: userId,
    scopes,
    audience: `vault.${VAULT}`,
    clientId: "t797-client",
    issuer,
    ttlSeconds: 600,
  });
  recordTokenMint(db, {
    jti: signed.jti,
    createdVia: "cli_mint",
    subject: userId,
    userId,
    clientId: "t797-client",
    scopes,
    expiresAt: signed.expiresAt,
  });
  return { token: signed.token, jti: signed.jti };
}

describe("Hub door /vault/<v>/api self-discovery and CORS (T-797)", () => {
  test("proxies GET /vault/<v>/api cleanly for write key, read-only key, and unauthenticated 401", async () => {
    const unauth = await fetch(`${issuer}/vault/${VAULT}/api`);
    expect(unauth.status).toBe(401);
    const unauthText = await unauth.text();
    expect(unauthText).not.toContain("Hub-proxied discovery vault");

    const write = await mint("write");
    const writeRes = await fetch(`${issuer}/vault/${VAULT}/api`, {
      headers: { authorization: `Bearer ${write.token}` },
    });
    expect(writeRes.status).toBe(200);
    expect(writeRes.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
    const writeMd = await writeRes.text();
    expect(writeMd).toContain(`${issuer}/vault/${VAULT}/api`);
    expect(writeMd).toContain("POST /api/records");
    expect(writeMd).toContain("Hub-proxied discovery vault");

    const read = await mint("read");
    const readRes = await fetch(`${issuer}/vault/${VAULT}/api?format=json`, {
      headers: { authorization: `Bearer ${read.token}` },
    });
    expect(readRes.status).toBe(200);
    const readJson = (await readRes.json()) as any;
    expect(readJson.vault).toBe(VAULT);
    expect(readJson.auth.level).toBe("read");
    expect(readJson.endpoints.every((e: any) => e.scope === "read")).toBe(true);
  });

  test("hub proxy preserves X-Parachute-Warnings and exposes it in Access-Control-Expose-Headers (including revoked-key 401)", async () => {
    const read = await mint("read");
    const warnRes = await fetch(`${issuer}/vault/${VAULT}/api/records?typ=task`, {
      headers: { authorization: `Bearer ${read.token}`, origin: "https://app.example" },
    });
    expect(warnRes.status).toBe(200);
    expect(warnRes.headers.get("access-control-expose-headers")).toContain("X-Parachute-Warnings");
    const warnings = JSON.parse(decodeURIComponent(warnRes.headers.get("x-parachute-warnings")!));
    expect(warnings[0]).toMatchObject({ code: "unknown_parameter", param: "typ", did_you_mean: "type" });

    // Revoked key intercepted at hub key door must expose the exact same CORS headers.
    revokeTokenByJti(db, read.jti, new Date());
    const revokedRes = await fetch(`${issuer}/vault/${VAULT}/api/records`, {
      headers: { authorization: `Bearer ${read.token}`, origin: "https://app.example" },
    });
    expect(revokedRes.status).toBe(401);
    expect(revokedRes.headers.get("access-control-expose-headers")).toContain("X-Parachute-Warnings");
  });
});
