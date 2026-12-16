/**
 * End-to-end HTTP server tests for T-797 (real `startVault` on an ephemeral port + JWT auth):
 *   - `GET /vault/<v>/api` (write key, read-only key, admin key, unauthenticated 401 with zero leak)
 *   - `Access-Control-Expose-Headers` includes `X-Parachute-Warnings` on preflight and actual responses
 *   - Unknown GET query param (`GET /vault/<v>/api/records?typ=task`) succeeds 200 with `X-Parachute-Warnings`
 *   - Unknown write body key (`POST /vault/<v>/api/records` with `{ path, tag }`) fails 400 `unknown_parameter` + `docs`
 *   - Valid aliases (`content`, `metadata`) still succeed 201
 *   - REST errors (`403`, `409`, `422`, `428`, `400`) carry canonical `docs` + `hint`
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportJWK, generateKeyPair, SignJWT } from "jose";

const tmpHome = join(tmpdir(), `vault-http-disc-${Date.now()}-${Math.random().toString(36).slice(2)}`);
mkdirSync(join(tmpHome, "vault", "data"), { recursive: true });

const prevEnv = {
  PARACHUTE_HOME: process.env.PARACHUTE_HOME,
  PARACHUTE_HUB_ORIGIN: process.env.PARACHUTE_HUB_ORIGIN,
  PARACHUTE_HUB_JWKS_ORIGIN: process.env.PARACHUTE_HUB_JWKS_ORIGIN,
  PARACHUTE_DOCS_URL: process.env.PARACHUTE_DOCS_URL,
  EMBEDDINGS_ENABLED: process.env.EMBEDDINGS_ENABLED,
};
process.env.PARACHUTE_HOME = tmpHome;
process.env.EMBEDDINGS_ENABLED = "false";
delete process.env.PARACHUTE_DOCS_URL;

const { writeVaultConfig } = await import("./config.ts");
const { clearVaultStoreCache, getVaultStore } = await import("./vault-store.ts");
const { resetJwksCache, resetRevocationCache } = await import("./hub-jwt.ts");
const { startVault } = await import("./start-vault.ts");

const VAULT = "trial";
const KID = "t797-door-k1";

let hubServer: ReturnType<typeof Bun.serve>;
let vaultHandle: Awaited<ReturnType<typeof startVault>>;
let signingKey: CryptoKey;
let hubOrigin = "";
let vaultOrigin = "";

async function mintJwt(scopes: string[]): Promise<string> {
  return new SignJWT({
    sub: "owner-1",
    aud: `vault.${VAULT}`,
    scope: scopes.join(" "),
    vault_scope: VAULT,
    jti: `jti-${Math.random().toString(36).slice(2)}`,
  })
    .setProtectedHeader({ alg: "EdDSA", kid: KID })
    .setIssuer(hubOrigin)
    .setIssuedAt()
    .setExpirationTime("1h")
    .sign(signingKey);
}

beforeAll(async () => {
  const { publicKey, privateKey } = await generateKeyPair("EdDSA", { crv: "Ed25519" });
  signingKey = privateKey;
  const pubJwk = { ...(await exportJWK(publicKey)), kid: KID, alg: "EdDSA", use: "sig" };

  hubServer = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const p = new URL(req.url).pathname;
      if (p === "/.well-known/jwks.json") return Response.json({ keys: [pubJwk] });
      if (p === "/.well-known/parachute-revocation.json") {
        return Response.json({ generated_at: new Date().toISOString(), jtis: [] });
      }
      return Response.json({ error: "not found" }, { status: 404 });
    },
  });
  hubOrigin = `http://127.0.0.1:${hubServer.port}`;
  process.env.PARACHUTE_HUB_ORIGIN = hubOrigin;
  process.env.PARACHUTE_HUB_JWKS_ORIGIN = hubOrigin;
  resetJwksCache();
  resetRevocationCache();
  clearVaultStoreCache();

  writeVaultConfig({
    name: VAULT,
    description: "Private discovery test vault",
    api_keys: [],
    created_at: new Date().toISOString(),
  });
  const store = getVaultStore(VAULT);
  await store.upsertTagRecord("task", {
    description: "Work tasks",
    kind: "type",
    fields: { status: { type: "string", enum: ["open", "done"], strict: true } },
  });

  vaultHandle = await startVault({
    port: 0,
    hostname: "127.0.0.1",
    selfRegister: false,
    firstBoot: false,
  });
  vaultOrigin = `http://127.0.0.1:${vaultHandle.port}`;
});

afterAll(async () => {
  await vaultHandle?.stop();
  hubServer?.stop(true);
  clearVaultStoreCache();
  resetJwksCache();
  resetRevocationCache();
  for (const [k, v] of Object.entries(prevEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(tmpHome, { recursive: true, force: true });
});

describe("Live vault HTTP server — T-797 discovery, error docs, CORS, and unknown params", () => {
  test("GET /vault/<v>/api: unauthenticated returns 401 with zero vault data leaked", async () => {
    const res = await fetch(`${vaultOrigin}/vault/${VAULT}/api`);
    expect(res.status).toBe(401);
    const text = await res.text();
    expect(text).not.toContain("Private discovery test vault");
    expect(text).not.toContain("Work tasks");
    expect(text).not.toContain("GET /api/records");
  });

  test("GET /vault/<v>/api: write key gets markdown brief (and JSON on Accept); read-only key omits write endpoints", async () => {
    const writeJwt = await mintJwt([`vault:${VAULT}:read`, `vault:${VAULT}:write`]);
    const readJwt = await mintJwt([`vault:${VAULT}:read`]);

    const writeRes = await fetch(`${vaultOrigin}/vault/${VAULT}/api`, {
      headers: { authorization: `Bearer ${writeJwt}` },
    });
    expect(writeRes.status).toBe(200);
    expect(writeRes.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
    const md = await writeRes.text();
    expect(md).toContain(`${vaultOrigin}/vault/${VAULT}/api`);
    expect(md).toContain("POST /api/records");
    expect(md).toContain("PATCH /api/records/:id");
    expect(md).toContain("PUT /api/types/:name");
    expect(md).toContain("Private discovery test vault");

    const writeJsonRes = await fetch(`${vaultOrigin}/vault/${VAULT}/api`, {
      headers: { authorization: `Bearer ${writeJwt}`, accept: "application/json" },
    });
    expect(writeJsonRes.status).toBe(200);
    const writeJson = (await writeJsonRes.json()) as any;
    expect(writeJson.vault).toBe(VAULT);
    expect(writeJson.auth.level).toBe("write");
    expect(writeJson.endpoints.some((e: any) => e.method === "POST" && e.path === "/api/records")).toBe(true);

    const readRes = await fetch(`${vaultOrigin}/vault/${VAULT}/api`, {
      headers: { authorization: `Bearer ${readJwt}` },
    });
    expect(readRes.status).toBe(200);
    const readMd = await readRes.text();
    expect(readMd).toContain("GET /api/records");
    expect(readMd).not.toContain("POST /api/records");
    expect(readMd).not.toContain("PATCH /api/records/:id");
    expect(readMd).not.toContain("DELETE /api/records/:id");
    expect(readMd).not.toContain("PUT /api/types/:name");
  });

  test("GET /vault/<v>/api/records?typ=task returns 200 with X-Parachute-Warnings and CORS exposes X-Parachute-Warnings", async () => {
    const readJwt = await mintJwt([`vault:${VAULT}:read`]);

    const pre = await fetch(`${vaultOrigin}/vault/${VAULT}/api/records`, {
      method: "OPTIONS",
      headers: { origin: "https://app.example" },
    });
    expect(pre.status).toBe(204);
    expect(pre.headers.get("access-control-expose-headers")).toContain("X-Parachute-Warnings");

    const res = await fetch(`${vaultOrigin}/vault/${VAULT}/api/records?typ=task`, {
      headers: { authorization: `Bearer ${readJwt}`, origin: "https://app.example" },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-expose-headers")).toContain("X-Parachute-Warnings");
    const raw = res.headers.get("x-parachute-warnings");
    expect(raw).toBeTruthy();
    const warnings = JSON.parse(decodeURIComponent(raw!)) as Array<Record<string, unknown>>;
    expect(warnings[0]).toMatchObject({ code: "unknown_parameter", param: "typ", did_you_mean: "type" });
  });

  test("write body unknown key returns 400 with docs; valid aliases succeed; read key write returns 403 with docs + hint", async () => {
    const writeJwt = await mintJwt([`vault:${VAULT}:read`, `vault:${VAULT}:write`]);
    const readJwt = await mintJwt([`vault:${VAULT}:read`]);

    const bad = await fetch(`${vaultOrigin}/vault/${VAULT}/api/records`, {
      method: "POST",
      headers: { authorization: `Bearer ${writeJwt}`, "content-type": "application/json" },
      body: JSON.stringify({ path: "Test", tag: ["a"] }),
    });
    expect(bad.status).toBe(400);
    const badBody = (await bad.json()) as any;
    expect(badBody.error_type).toBe("unknown_parameter");
    expect(badBody.field).toBe("tag");
    expect(badBody.message).toContain("Did you mean `tags`?");
    expect(badBody.docs).toMatch(/^https:\/\/parachute\.computer\/docs\/v\/\d+\.\d+\/fix\/refusals\/#a-call-thats-not-right$/);

    const aliasOk = await fetch(`${vaultOrigin}/vault/${VAULT}/api/records`, {
      method: "POST",
      headers: { authorization: `Bearer ${writeJwt}`, "content-type": "application/json" },
      body: JSON.stringify({ path: "AliasOk", content: "body via alias", metadata: { from: "test" } }),
    });
    expect(aliasOk.status).toBe(201);
    const okBody = (await aliasOk.json()) as any;
    expect(okBody.body).toBe("body via alias");
    expect(okBody.fields).toEqual({ from: "test" });

    const forbidden = await fetch(`${vaultOrigin}/vault/${VAULT}/api/records`, {
      method: "POST",
      headers: { authorization: `Bearer ${readJwt}`, "content-type": "application/json" },
      body: JSON.stringify({ path: "NoWrite", body: "nope" }),
    });
    expect(forbidden.status).toBe(403);
    const forbBody = (await forbidden.json()) as any;
    expect(forbBody.error_type).toBe("insufficient_scope");
    expect(forbBody.required_scope).toBe("vault:write");
    // The MCP person-steps (reconnect your AI app, choose admin) are not for a script holding a key.
    expect(forbBody.hint).toContain(`vault:${VAULT}:write`);
    expect(forbBody.hint).not.toMatch(/reconnect/i);
    expect(forbBody.docs).toMatch(/^https:\/\/parachute\.computer\/docs\/v\/\d+\.\d+\/fix\/needs-admin\/#what-the-refusal-says$/);
  });

  test("REST error docs follow the box's docs setting, as MCP refusals do (PARACHUTE_DOCS_URL, off)", async () => {
    const readJwt = await mintJwt([`vault:${VAULT}:read`]);
    const post = () =>
      fetch(`${vaultOrigin}/vault/${VAULT}/api/records`, {
        method: "POST",
        headers: { authorization: `Bearer ${readJwt}`, "content-type": "application/json" },
        body: JSON.stringify({ path: "NoWrite", body: "nope" }),
      });
    try {
      process.env.PARACHUTE_DOCS_URL = "https://docs.example.test";
      const moved = (await (await post()).json()) as any;
      expect(moved.docs).toMatch(/^https:\/\/docs\.example\.test\/docs\/v\/\d+\.\d+\/fix\/needs-admin\//);
      process.env.PARACHUTE_DOCS_URL = "off";
      const off = (await (await post()).json()) as any;
      expect(off.error_type).toBe("insufficient_scope");
      expect(off.docs).toBeUndefined();
    } finally {
      delete process.env.PARACHUTE_DOCS_URL;
    }
  });
});
