/**
 * T-797 cold-simulation fixes, end to end (a real `startVault` on an ephemeral port, hub JWTs, `fetch`): the friction
 * an HTTP-only agent hit with nothing but `GET /api` (H1–H4, M1–M4, M6, L1). Made-up data only.
 *
 * Kept from the discovery suite's setup:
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

const tmpHome = join(tmpdir(), `vault-http-sim-${Date.now()}-${Math.random().toString(36).slice(2)}`);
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

const VAULT = "sim";
const KID = "t797-sim-k1";

let hubServer: ReturnType<typeof Bun.serve>;
let vaultHandle: Awaited<ReturnType<typeof startVault>>;
let signingKey: CryptoKey;
let hubOrigin = "";
let vaultOrigin = "";

async function mintJwt(scopes: string[], permissions?: Record<string, unknown>): Promise<string> {
  return new SignJWT({
    sub: "owner-1",
    aud: `vault.${VAULT}`,
    scope: scopes.join(" "),
    vault_scope: VAULT,
    ...(permissions && { permissions }),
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
    description: "Made-up coaching vault",
    api_keys: [],
    created_at: new Date().toISOString(),
  });
  const store = getVaultStore(VAULT);
  await store.upsertTagRecord("task", {
    description: "Work tasks",
    kind: "type",
    fields: { status: { type: "string", enum: ["open", "done"], strict: true } },
  });
  // A field saved before unknown keys were refused (T-797 H1): `values` was stored and meant nothing.
  await store.upsertTagRecord("legacy-client", {
    description: "Saved with a stray key",
    kind: "type",
    fields: { status: { type: "string", values: ["active", "paused"] } as never },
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


const api = (p: string) => `${vaultOrigin}/vault/${VAULT}/api${p}`;
const keys = {
  read: () => mintJwt([`vault:${VAULT}:read`]),
  write: () => mintJwt([`vault:${VAULT}:read`, `vault:${VAULT}:write`]),
};

async function call(key: string, method: string, p: string, body?: unknown): Promise<{ status: number; body: any; warnings: any[] }> {
  const res = await fetch(api(p), {
    method,
    headers: { authorization: `Bearer ${key}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const raw = res.headers.get("X-Parachute-Warnings");
  const text = await res.text();
  let parsed: any = text;
  try {
    parsed = JSON.parse(text);
  } catch {
    // markdown
  }
  return { status: res.status, body: parsed, warnings: raw ? JSON.parse(decodeURIComponent(raw)) : [] };
}

describe("T-797 H1: PUT /api/types/:name refuses a key no field takes", () => {
  test("`values`, `target`, `multiple` are refused 400 unknown_parameter with the key they mean; nothing is saved", async () => {
    const w = await keys.write();
    for (const [key, spec, means] of [
      ["values", { type: "string", values: ["active", "paused"], strict: true }, "enum"],
      ["target", { type: "reference", target: ["client"] }, "target_types"],
      ["multiple", { type: "reference", multiple: true }, "cardinality"],
    ] as const) {
      const r = await call(w, "PUT", "/types/h1-client", { fields: { status: spec } });
      expect(r.status, JSON.stringify(r.body)).toBe(400);
      expect(r.body.error_type).toBe("unknown_parameter");
      expect(r.body.field).toBe(`fields.status.${key}`);
      expect(r.body.did_you_mean).toBe(means);
      expect(r.body.hint).toContain(means);
      expect(r.body.docs).toMatch(/\/fix\/refusals\//);
    }
    expect((await call(w, "GET", "/types/h1-client")).status).toBe(404);
    // A nested field is walked too.
    const nested = await call(w, "PUT", "/types/h1-place", { fields: { address: { type: "object", fields: { city: { type: "string", choices: ["a"] } } } } });
    expect(nested.status).toBe(400);
    expect(nested.body.field).toBe("fields.address.city.choices");
  });

  test("with `enum`, a write key's strict field holds: a bad value is refused 422", async () => {
    const w = await keys.write();
    const put = await call(w, "PUT", "/types/h1-coachee", { fields: { status: { type: "string", enum: ["active", "paused"], strict: true } } });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    const bad = await call(w, "POST", "/records", { path: "H1/Bogus", types: ["h1-coachee"], fields: { status: "BOGUS" } });
    expect(bad.status).toBe(422);
    expect(bad.body.error_type).toBe("schema_validation");
  });

  test("a key saved before the check can be sent back unchanged; fixing it (`values` → `enum`) is no admin change", async () => {
    const w = await keys.write();
    // Sending the stored declaration back as it is (a read-modify-write) still works.
    const stored = (await call(w, "GET", "/types/legacy-client")).body.fields;
    expect(stored.status.values).toEqual(["active", "paused"]);
    const same = await call(await mintJwt([`vault:${VAULT}:read`, `vault:${VAULT}:write`, `vault:${VAULT}:admin`]), "PUT", "/types/legacy-client", { fields: stored });
    expect(same.status, JSON.stringify(same.body)).toBe(200);

    // A type a write key made, carrying a stray key an older engine let in: the write key may swap it for `enum`.
    expect((await call(w, "PUT", "/types/h1-made", { fields: { status: { type: "string" } } })).status).toBe(200);
    const store = getVaultStore(VAULT);
    const rec = await store.getTagRecord("h1-made");
    store.db.prepare("UPDATE types SET fields = ? WHERE name = ?").run(JSON.stringify({ ...rec!.fields, status: { type: "string", values: ["a", "b"] } }), "h1-made");
    const fix = await call(w, "PUT", "/types/h1-made", { fields: { status: { type: "string", enum: ["a", "b"] } } });
    expect(fix.status, JSON.stringify(fix.body)).toBe(200);
    expect(fix.body.fields.status).toEqual({ type: "string", enum: ["a", "b"] });
  });
});

describe("T-797 H4 + M6: a read key's 403s name the scope it lacks and what to do", () => {
  test("PUT /api/types/:name with a read key: 403 vault:write (not admin), with a hint", async () => {
    const r = await call(await keys.read(), "PUT", "/types/h4-new", { description: "x" });
    expect(r.status).toBe(403);
    expect(r.body.error_type).toBe("insufficient_scope");
    expect(r.body.required_scope).toBe("vault:write");
    expect(r.body.message).toContain(`vault:${VAULT}:write`);
    expect(r.body.hint).toContain("write key for this vault");
  });

  test("a change to a type named by a domain, or one no write key may make: 403 vault:admin, since a write key would be refused too", async () => {
    const admin = await mintJwt([`vault:${VAULT}:read`, `vault:${VAULT}:write`, `vault:${VAULT}:admin`]);
    const [app, kid] = ["dev.example.h4/thing", "dev.example.h4/kid"];
    for (const [type, body] of [[app, {}], ["h4-mine", {}], ["h4-other", {}], ["h4-spare", {}], ["h4-up", {}], [kid, { parent_names: ["h4-up"] }], ["h4-under", { parent_names: [app] }]] as const)
      expect((await call(admin, "PUT", `/types/${encodeURIComponent(type)}`, { description: "x", ...body })).status).toBe(200);
    expect((await call(admin, "POST", "/records", { path: "H4/label", tags: ["dev.example.h4/label"], body: "x" })).status).toBe(201);
    const at = (type: string, sub = "") => `/types/${encodeURIComponent(type)}${sub}`;
    const [read, write] = [await keys.read(), await keys.write()];
    const cases: [string, string, string, unknown?][] = [
      ["vault:admin", "PUT", at("dev.example.h4/new"), { description: "x" }],
      ["vault:admin", "PUT", at(app), { fields: { h4a: { type: "string" } } }],
      ["vault:admin", "PUT", at("h4-mine"), { parent_names: [app] }],
      ["vault:admin", "POST", at("dev.example.h4/label", "/promote"), {}],
      ["vault:admin", "POST", at("h4-mine", "/rename"), { new_name: "dev.example.h4/mine" }],
      ["vault:admin", "POST", at("h4-up", "/rename"), { new_name: "h4-up2" }],
      ["vault:admin", "POST", at(app, "/migrate"), { field: "x", transform: { kind: "to_string" } }],
      ["vault:admin", "POST", "/types/merge", { sources: ["h4-mine"], target: app }],
      ["vault:admin", "POST", "/types/merge", { sources: ["h4-up"], target: "h4-mine" }],
      ["vault:admin", "DELETE", at(app)],
      // What a write key may do still says write. A body that can't be read is judged by the name alone.
      ["vault:write", "PUT", at("h4-under"), { parent_names: [app] }],
      ["vault:write", "POST", "/types/merge", { sources: ["h4-spare"], target: "h4-other" }],
      ["vault:write", "POST", at("h4-mine", "/rename"), { new_name: "h4-mine2" }],
      ["vault:write", "DELETE", at("h4-other")],
    ];
    for (const [scope, method, path, body] of cases) {
      const r = await call(read, method, path, body);
      expect([method, path, r.status, r.body.required_scope]).toEqual([method, path, 403, scope]);
      expect(r.body.hint).toContain(scope === "vault:admin" ? "admin key" : "write key");
      // The scope named is the one that lets it through.
      if (scope === "vault:admin") expect([path, (await call(write, method, path, body)).status]).toEqual([path, 403]);
    }
    for (const [, method, path, body] of cases.slice(-4)) expect([path, (await call(write, method, path, body)).status]).toEqual([path, 200]);
    expect((await call(read, "PUT", at("h4-mine"), [1])).body.required_scope).toBe("vault:write");
    // A body the judgement chokes on is still a plain 403.
    expect((await call(admin, "PUT", at("h4-odd"), { fields: { h4s: { type: "string" } } })).status).toBe(200);
    expect((await call(admin, "POST", "/records", { path: "H4/odd", types: ["h4-odd"], fields: { h4s: "v" }, body: "x" })).status).toBe(201);
    const odd = await call(read, "PUT", at("h4-odd"), { fields: { h4s: { type: "string", enum: [{ toString: 1, valueOf: 1 }] } } });
    expect([odd.status, odd.body.error_type]).toEqual([403, "insufficient_scope"]);
    // A key that can't read the vault, or that skills are withheld from, learns nothing of a type's records from the scope
    // it is told. What needs admin by the names and the change alone still says admin.
    for (const key of [await mintJwt([`vault:${VAULT}:migrate`]), await mintJwt([`vault:${VAULT}:read`], { skills_pin: "none" })]) {
      const told = async (type: string) => { const r = await call(key, "DELETE", at(type)); return [r.status, r.body.required_scope]; };
      expect(await told("h4-odd")).toEqual([403, "vault:write"]);
      expect(await told("h4-nosuch")).toEqual([403, "vault:write"]);
      expect(await told(app)).toEqual([403, "vault:admin"]);
      const always: [string, string, unknown?][] = [
        ...["_default", "_h4", "parachute/skill", "view", "guide"].map((n): [string, string] => ["DELETE", at(n)]),
        ["PUT", at("_default"), { description: "x" }],
        ["PUT", at("parachute/skill"), { description: "x" }],
        ["PUT", at("h4-odd"), { max_versions: 1 }],
        ["PUT", at("h4-odd"), { parent_names: [app] }],
        ["POST", at("_default", "/migrate"), { field: "x", transform: { kind: "to_string" } }],
        ["POST", at("h4-odd", "/rename"), { new_name: "_h4" }],
        ["POST", at("h4-odd", "/rename"), { new_name: "dev.example.h4/other" }],
        ["POST", "/types/merge", { sources: ["h4-odd"], target: "_default" }],
        ["POST", "/types/merge", { sources: ["h4-odd"], target: app }],
        ["POST", "/types/merge", { sources: [app], target: "h4-odd" }],
        // Whether these need admin hangs on which type has which parent, so they always say it.
        ["PUT", at("h4-kid"), { parent_names: [] }],
        ["PUT", at("h4-kid"), { description: "x", parent_names: null }],
        ["POST", "/types/merge", { sources: ["h4-parent"], target: "h4-odd" }],
      ];
      expect((await call(admin, "PUT", at("h4-kid"), { parent_names: ["h4-parent"] })).status).toBe(200);
      // The same words for types that aren't there.
      for (const [method, path, body] of [["PUT", at("h4-nosuch"), { parent_names: [] }], ["POST", "/types/merge", { sources: ["h4-no1"], target: "h4-no2" }]] as const)
        expect([path, (await call(key, method, path, body)).body.required_scope]).toEqual([path, "vault:admin"]);
      for (const [method, path, body] of always) {
        expect([method, path, (await call(key, method, path, body)).body.required_scope]).toEqual([method, path, "vault:admin"]);
        expect([method, path, (await call(write, method, path, body)).status]).toEqual([method, path, 403]);
      }
      // A plain change says write, and so does a body nothing can be made of.
      for (const body of [{ description: "x" }, { fields: { h4z: { type: "string" } } }, [1]])
        expect((await call(key, "PUT", at("h4-odd"), body)).body.required_scope).toBe("vault:write");
    }
  });

  test("PUT /api/tags/:name stays admin (Prism pins it), and every scope 403 carries a hint without MCP's reconnect words", async () => {
    const tags = await call(await keys.read(), "PUT", "/tags/h4-plain", { description: "x" });
    expect(tags.status).toBe(403);
    expect(tags.body.required_scope).toBe("vault:admin");
    const post = await call(await keys.read(), "POST", "/records", { path: "H4/x", body: "x" });
    expect(post.body.required_scope).toBe("vault:write");
    for (const r of [tags, post]) {
      expect(typeof r.body.hint).toBe("string");
      expect(r.body.hint).not.toMatch(/reconnect/i);
    }
  });
});

describe("T-797 H3: a name with a `/` in the URL path", () => {
  test("GET /api/records/Folder/Name and /api/types/parachute/theme: 404 with the %2F form to use; the encoded form reads", async () => {
    const w = await keys.write();
    expect((await call(w, "POST", "/records", { path: "H3Clients/Alex-Rivera", body: "made up" })).status).toBe(201);
    const rec = await call(w, "GET", "/records/H3Clients/Alex-Rivera");
    expect(rec.status).toBe(404);
    expect(rec.body.did_you_mean).toBe("/api/records/H3Clients%2FAlex-Rivera");
    expect(rec.body.hint).toContain("?path=H3Clients%2FAlex-Rivera");
    expect((await call(w, "GET", rec.body.did_you_mean.replace(/^\/api/, ""))).status).toBe(200);

    const type = await call(w, "GET", "/types/parachute/theme");
    expect(type.status).toBe(404);
    expect(type.body.did_you_mean).toBe("/api/types/parachute%2Ftheme");
    expect((await call(w, "GET", "/types/parachute%2Ftheme")).status).toBe(200);
  });

  test("the hint names no record: a path that doesn't exist gets the same answer", async () => {
    const w = await keys.write();
    const a = await call(w, "GET", "/records/H3Clients/Alex-Rivera");
    const b = await call(w, "GET", "/records/H3Nobody/Here");
    expect(Object.keys(a.body).sort()).toEqual(Object.keys(b.body).sort());
    expect(b.status).toBe(404);
  });
});

describe("T-797 M1: GET /api/records?sort=", () => {
  test("`sort=newest` warns with the two values and the nearer one; `sort=DESC` sorts newest first", async () => {
    const w = await keys.write();
    for (const n of [1, 2, 3]) expect((await call(w, "POST", "/records", { path: `M1/r${n}`, body: `m1 ${n}` })).status).toBe(201);
    const bad = await call(w, "GET", "/records?path_prefix=M1/&sort=newest");
    expect(bad.status).toBe(200);
    const warn = bad.warnings.find((x) => x.param === "sort");
    expect(warn, JSON.stringify(bad.warnings)).toBeTruthy();
    expect(warn.code).toBe("invalid_value");
    expect(warn.did_you_mean).toBe("desc");
    expect(warn.valid).toEqual(["asc", "desc"]);
    const desc = await call(w, "GET", "/records?path_prefix=M1/&sort=DESC");
    expect(desc.warnings.find((x) => x.param === "sort")).toBeUndefined();
    expect(desc.body.map((r: any) => r.path)).toEqual(["M1/r3", "M1/r2", "M1/r1"]);
  });
});

describe("T-797 M2: POST /api/records if_exists", () => {
  test("an unknown value is refused 400 naming the four; nothing is written", async () => {
    const w = await keys.write();
    expect((await call(w, "POST", "/records", { path: "M2/one", body: "first" })).status).toBe(201);
    const r = await call(w, "POST", "/records", { path: "M2/one", body: "dup", if_exists: "skip" });
    expect(r.status).toBe(400);
    expect(r.body.field).toBe("if_exists");
    expect(r.body.valid).toEqual(["error", "ignore", "update", "replace"]);
    expect(r.body.did_you_mean).toBe("ignore");
    const batch = await call(w, "POST", "/records", { records: [{ path: "M2/two", body: "x" }, { path: "M2/three", body: "x", if_exists: "overwrite" }] });
    expect(batch.status).toBe(400);
    expect(batch.body.did_you_mean).toBe("replace");
    expect(batch.body.index).toBe(1);
    expect((await call(w, "GET", "/records/M2%2Ftwo")).status).toBe(404);
    expect((await call(w, "GET", "/records/M2%2Fone")).body.body).toBe("first");
  });

  test("a taken path's 409 names if_exists; ignore still answers 201 with existed: true (pinned by door/client-ids)", async () => {
    const w = await keys.write();
    const taken = await call(w, "POST", "/records", { path: "M2/one", body: "dup" });
    expect(taken.status).toBe(409);
    expect(taken.body.hint).toContain("if_exists");
    const ignored = await call(w, "POST", "/records", { path: "M2/one", body: "dup", if_exists: "ignore" });
    expect(ignored.status).toBe(201);
    expect(ignored.body.existed).toBe(true);
  });
});

describe("T-797 M3: restoring a deleted record", () => {
  test("its types and plain tags come back with it", async () => {
    const w = await keys.write();
    expect((await call(w, "PUT", "/types/m3-client", { fields: { focus: { type: "string" } } })).status).toBe(200);
    const made = await call(w, "POST", "/records", { path: "M3/Alex", body: "made up", types: ["m3-client"], tags: ["m3-cohort"], fields: { focus: "delegation" } });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    expect((await call(w, "DELETE", `/records/${made.body.id}`)).status).toBeLessThan(300);
    const deleted = await call(w, "GET", "/history/deleted");
    const tomb = deleted.body.notes?.find((n: any) => n.id === made.body.id) ?? deleted.body.find?.((n: any) => n.id === made.body.id);
    expect(tomb, JSON.stringify(deleted.body).slice(0, 400)).toBeTruthy();
    const versions = await call(w, "GET", `/records/${made.body.id}/versions`);
    const ix = versions.body.versions.find((v: any) => v.op === "delete")?.version_ix ?? versions.body.versions[0].version_ix;
    const back = await call(w, "POST", `/records/${made.body.id}/restore`, { version_ix: ix });
    expect(back.status, JSON.stringify(back.body)).toBe(200);
    expect(back.body.recreated).toBe(true);
    expect(back.body.types).toEqual(["m3-client"]);
    expect(back.body.tags).toEqual(["m3-cohort"]);
    expect(back.body.fields).toEqual({ focus: "delegation" });
    expect(back.body.warnings).toBeUndefined();
    const byType = await call(w, "GET", "/records?type=m3-client");
    expect(byType.body.map((r: any) => r.id)).toContain(made.body.id);
  });

  test("a type deleted meanwhile is left off and named, never made again", async () => {
    const w = await keys.write();
    expect((await call(w, "PUT", "/types/m3-gone", { fields: { n: { type: "string" } } })).status).toBe(200);
    const made = await call(w, "POST", "/records", { path: "M3/Gone", body: "made up", types: ["m3-gone"] });
    expect((await call(w, "DELETE", `/records/${made.body.id}`)).status).toBeLessThan(300);
    expect((await call(w, "DELETE", "/types/m3-gone")).status).toBeLessThan(300);
    const versions = await call(w, "GET", `/records/${made.body.id}/versions`);
    const back = await call(w, "POST", `/records/${made.body.id}/restore`, { version_ix: versions.body.versions[0].version_ix });
    expect(back.status, JSON.stringify(back.body)).toBe(200);
    expect(back.body.types).toEqual([]);
    expect(back.body.warnings?.[0]?.code).toBe("types_left_off");
    expect((await call(w, "GET", "/types/m3-gone")).status).toBe(404);
  });
});

describe("T-797 M3 (review): a type whose rules today the old fields break", () => {
  test("the record still comes back, without that type, and the warning names it", async () => {
    const w = await keys.write();
    const admin = await mintJwt([`vault:${VAULT}:read`, `vault:${VAULT}:write`, `vault:${VAULT}:admin`]);
    expect((await call(w, "PUT", "/types/m3-strict", { fields: { focus: { type: "string" } } })).status).toBe(200);
    const made = await call(w, "POST", "/records", { path: "M3/Strict", body: "made up", types: ["m3-strict"], tags: ["m3-kept"] });
    expect((await call(w, "DELETE", `/records/${made.body.id}`)).status).toBeLessThan(300);
    // Since the delete, the type gained a strict required field the old record lacks.
    const tightened = await call(admin, "PUT", "/types/m3-strict", { fields: { owner: { type: "string", required: true, strict: true } } });
    expect(tightened.status, JSON.stringify(tightened.body)).toBe(200);
    const versions = await call(w, "GET", `/records/${made.body.id}/versions`);
    const back = await call(w, "POST", `/records/${made.body.id}/restore`, { version_ix: versions.body.versions[0].version_ix });
    expect(back.status, JSON.stringify(back.body)).toBe(200);
    expect(back.body.types).toEqual([]);
    expect(back.body.tags).toEqual(["m3-kept"]);
    expect(back.body.warnings?.find((x: any) => x.code === "types_left_off")?.types).toEqual(["m3-strict"]);
  });

  test("when a parent type's rule is what breaks, only the child is left off; its other types come back", async () => {
    const w = await keys.write();
    const admin = await mintJwt([`vault:${VAULT}:read`, `vault:${VAULT}:write`, `vault:${VAULT}:admin`]);
    expect((await call(w, "PUT", "/types/m3p-parent", { fields: { focus: { type: "string" } } })).status).toBe(200);
    const child = await call(w, "PUT", "/types/m3p-child", { parent_names: ["m3p-parent"], fields: { n: { type: "string" } } });
    expect(child.status, JSON.stringify(child.body)).toBe(200);
    expect((await call(w, "PUT", "/types/m3p-other", { fields: { m: { type: "string" } } })).status).toBe(200);
    const made = await call(w, "POST", "/records", { path: "M3/Inherit", body: "made up", types: ["m3p-child", "m3p-other"] });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    expect((await call(w, "DELETE", `/records/${made.body.id}`)).status).toBeLessThan(300);
    const tightened = await call(admin, "PUT", "/types/m3p-parent", { fields: { owner: { type: "string", required: true, strict: true } } });
    expect(tightened.status, JSON.stringify(tightened.body)).toBe(200);
    const versions = await call(w, "GET", `/records/${made.body.id}/versions`);
    const back = await call(w, "POST", `/records/${made.body.id}/restore`, { version_ix: versions.body.versions[0].version_ix });
    expect(back.status, JSON.stringify(back.body)).toBe(200);
    expect(back.body.types).toEqual(["m3p-other"]);
    expect(back.body.warnings?.find((x: any) => x.code === "types_left_off")?.types).toEqual(["m3p-child"]);
  });
});

describe("T-797 review: the smaller edges", () => {
  test("the brief's field-spec words name every key a field takes", async () => {
    const { WRITABLE_FIELD_SPEC_KEYS } = await import("../core/src/tag-schemas.ts");
    const { REST_SHAPES } = await import("../core/src/rest/api-brief.ts");
    for (const k of WRITABLE_FIELD_SPEC_KEYS) expect(REST_SHAPES.type_fields, k).toContain(`\`${k}\``);
  });

  test("`optional` is not sent to `required`; `sort=newest_first` is desc and `sort=updated_at` gets no wrong guess", async () => {
    const w = await keys.write();
    const r = await call(w, "PUT", "/types/edge-opt", { fields: { nick: { type: "string", optional: true } } });
    expect(r.status).toBe(400);
    expect(r.body.did_you_mean).not.toBe("required");
    const nf = await call(w, "GET", "/records?sort=newest_first");
    expect(nf.warnings.find((x) => x.param === "sort")?.did_you_mean).toBe("desc");
    const guesses: Record<string, string | undefined> = { newest_last: "asc", oldest_last: "desc", least_recent: "asc", most_recent: "desc", up: "asc", down: "desc", "-updated_at": "desc", created_at: undefined, desc_last_modified: "desc", chronological_reverse: "desc", "-oldest": "desc", reverse: "desc", nulls_last: undefined, constructor: undefined, desc_nulls_last: "desc", asc_nulls_first: "asc", "-nulls_last": undefined, nulls_last_reverse: "desc", "-updated_at_nulls_last": "desc", "nulls_last-desc": "desc", "nulls_first-newest": "desc", "-nulls_last_desc": "desc", nulls_first_last: "desc" };
    for (const [given, want] of Object.entries(guesses)) {
      const g = await call(w, "GET", `/records?sort=${encodeURIComponent(given)}`);
      expect(g.warnings.find((x) => x.param === "sort")?.did_you_mean, given).toBe(want);
    }
    const ua = await call(w, "GET", "/records?sort=updated_at");
    const uaw = ua.warnings.find((x) => x.param === "sort");
    expect(uaw?.did_you_mean).toBeUndefined();
    expect(uaw?.message).toContain("order_by");
  });

  test("a sub-route's word with the wrong method, or an empty type name, gets no slash hint", async () => {
    const w = await keys.write();
    const made = await call(w, "POST", "/records", { path: "Edge/one", body: "x" });
    const wrongMethod = await call(w, "DELETE", `/records/${made.body.id}/restore`);
    expect(wrongMethod.status).toBeGreaterThanOrEqual(400);
    expect(wrongMethod.body.did_you_mean).toBeUndefined();
    const empty = await call(w, "GET", "/types/");
    expect(empty.body.did_you_mean).toBeUndefined();
  });

  test("a slashed name before a sub-route keeps the sub-route in the %2F form", async () => {
    const w = await keys.write();
    const type = await call(w, "GET", "/types/parachute/theme/effective");
    expect(type.status).toBe(404);
    expect(type.body.did_you_mean).toBe("/api/types/parachute%2Ftheme/effective");
    expect((await call(w, "GET", "/types/parachute%2Ftheme/effective")).status).toBe(200);
    const rec = await call(w, "GET", "/records/H3Meetings/Weekly/versions");
    expect(rec.status).toBe(404);
    expect(rec.body.did_you_mean).toBe("/api/records/H3Meetings%2FWeekly/versions");
    const plain = await call(w, "GET", "/records/H3Meetings/Weekly");
    expect(plain.body.did_you_mean).toBe("/api/records/H3Meetings%2FWeekly");
    // A folder called `imports` is part of the path, not the git-import route.
    const folder = await call(w, "GET", "/records/H3Projects/Site/imports/archive");
    expect(folder.body.did_you_mean).toBe("/api/records/H3Projects%2FSite%2Fimports%2Farchive");
    const version = await call(w, "GET", "/records/H3Projects/Site/versions/3");
    expect(version.body.did_you_mean).toBe("/api/records/H3Projects%2FSite/versions/3");
    // A one-segment id with a trailing slash after a route word is no slashed name.
    const trailing = await call(w, "GET", `/records/${(await call(w, "POST", "/records", { path: "H3Edge/t", body: "x" })).body.id}/versions/`);
    expect(trailing.status).toBe(404);
    expect(trailing.body.did_you_mean).toBeUndefined();
    expect((await call(w, "GET", "/types/h3client/effective/")).body.did_you_mean).toBeUndefined();
    // A route's word as the second folder of a real path still gets the hint; a GET is split only at a route it reads.
    expect((await call(w, "GET", "/records/H3Plans/migrate/2025")).body.did_you_mean).toBe("/api/records/H3Plans%2Fmigrate%2F2025");
    expect((await call(w, "GET", "/records/H3Ops/Runbooks/restore")).body.did_you_mean).toBe("/api/records/H3Ops%2FRunbooks%2Frestore");
    expect((await call(w, "GET", "/types/doc/attachments")).body.did_you_mean).toBe("/api/types/doc%2Fattachments");
    // A hint names only a sub-route the request's method serves.
    expect((await call(w, "GET", "/types/parachute/theme/conformance")).body.did_you_mean).toBe("/api/types/parachute%2Ftheme%2Fconformance");
    expect((await call(w, "GET", "/records/H3Clients/Alex/attachments/abc")).body.did_you_mean).toBe("/api/records/H3Clients%2FAlex%2Fattachments%2Fabc");
    expect((await call(w, "DELETE", "/records/H3Clients/Alex/attachments/abc")).body.did_you_mean).toBe("/api/records/H3Clients%2FAlex/attachments/abc");
    expect((await call(w, "DELETE", "/records/H3Ops/Runbooks/restore")).body.did_you_mean).toBe("/api/records/H3Ops%2FRunbooks%2Frestore");
    // A one-segment id with a POST-only route's word and a trailing slash is no slashed name, whatever the method.
    expect((await call(w, "GET", "/records/H3abc/restore/")).body.did_you_mean).toBeUndefined();
  });

  test("a tag-scoped read key changing a type is not told a write key would do", async () => {
    const scoped = await new SignJWT({
      sub: "owner-1", aud: `vault.${VAULT}`, scope: `vault:${VAULT}:read`, vault_scope: VAULT,
      permissions: { scoped_tags: ["task"] }, jti: `jti-${Math.random().toString(36).slice(2)}`,
    }).setProtectedHeader({ alg: "EdDSA", kid: KID }).setIssuer(hubOrigin).setIssuedAt().setExpirationTime("1h").sign(signingKey);
    const r = await call(scoped, "PUT", "/types/task", { description: "x" });
    expect(r.status).toBe(403);
    expect(r.body.required_scope).toBe("vault:admin");
  });
});

describe("T-797 M4: query aliases and paging words", () => {
  test("`fields[status]=active` filters records cleanly; `filter[status]=active` suggests `fields[status][eq]`", async () => {
    const w = await keys.write();
    const ok = await call(w, "GET", `/records?${encodeURIComponent("fields[status]")}=active&${encodeURIComponent("fields[n][gte]")}=3`);
    expect(ok.status).toBe(200);
    expect(ok.warnings.filter((x) => x.code === "unknown_parameter")).toEqual([]);

    const r = await call(w, "GET", `/records?${encodeURIComponent("filter[status]")}=active&${encodeURIComponent("where[n][gte]")}=3`);
    expect(r.status).toBe(200);
    const byParam = Object.fromEntries(r.warnings.filter((x) => x.code === "unknown_parameter").map((x) => [x.param, x.did_you_mean]));
    expect(byParam["filter[status]"]).toBe("fields[status][eq]");
    expect(byParam["where[n][gte]"]).toBe("fields[n][gte]");
  });

  test("a cut page says to pass an empty ?cursor= for {records, next_cursor}", async () => {
    const w = await keys.write();
    const r = await call(w, "GET", "/records?limit=1");
    const cut = r.warnings.find((x) => x.code === "truncated");
    expect(cut?.message).toContain("?cursor= (empty on the first page)");
    expect(cut?.message).toContain("{records, next_cursor}");
  });
});

describe("T-797 L1: a stale write's 409 names the field as the record has it", () => {
  test("the hint says updatedAt, the record's own key", async () => {
    const w = await keys.write();
    const made = await call(w, "POST", "/records", { path: "L1/one", body: "x" });
    const stale = await call(w, "PATCH", `/records/${made.body.id}`, { body: "y", if_updated_at: "2020-01-01T00:00:00.000Z" });
    expect(stale.status).toBe(409);
    expect(stale.body.hint).toContain("`updatedAt`");
  });
});

describe("T-797 H2: GET /api speaks REST", () => {
  test("no MCP tool directive in either form; the shapes a cold caller needs are there", async () => {
    const w = await keys.write();
    const md = (await call(w, "GET", "")).body as string;
    for (const mcp of ["query-records {", "query-notes", "docs {search}", "vault-info", "add-attachment", "update-record", "manage-types {"]) {
      expect(md, mcp).not.toContain(mcp);
    }
    for (const shape of ["target_types", "cardinality", "{\"add\": [...], \"remove\": [...]}", "if_exists", "sort=desc", "?cursor=", "%2F", "X-Parachute-Warnings", "decodeURIComponent", "GET /api/storage/:dir/:file", "GET /api/history/deleted", "near[depth]"]) {
      expect(md, shape).toContain(shape);
    }
    // The vault section still carries the vault: its description and its types with their fields.
    expect(md).toContain("Made-up coaching vault");
    expect(md).toContain("task: status (string, one of open/done, strict)");

    const j = (await call(w, "GET", "?format=json")).body;
    expect(j.projection.query_hints.join("\n")).not.toMatch(/query-notes|metadata:|\{ *type:/);
    expect(j.projection.query_hints.join("\n")).toContain("GET /api/records?type=X");
    expect(j.brief).not.toMatch(/query-records|vault-info|docs \{/);
    expect(j.shapes.type_fields).toContain("target_types");
  });

  test("a read key is never told how to upload or write", async () => {
    const r = await keys.read();
    const md = (await call(r, "GET", "")).body as string;
    expect(md).not.toContain("storage/upload");
    expect(md).not.toContain("POST {base}");
    expect(md).not.toContain("## Write shapes");
    const j = (await call(r, "GET", "?format=json")).body;
    expect(JSON.stringify(j)).not.toContain("storage/upload");
    expect(j.shapes.create).toBeUndefined();
  });
});

// T-592 S5-1: #303 refused unknown body keys on POST …/attachments, and `metadata` was one. Shipped Parachute Apps
// send it (the App's outbox, its applet vault deps and the applet kit's web side: `{ path, mimeType, original_name?,
// transcribe?, transcription?, segment_index?, metadata: { name, width, height, seconds } }`), so every attach they
// queued was parked as refused for good. `metadata` is accepted again, as before #303; the records twin takes it
// under its record word `fields` too. A key nobody sends is still refused.
describe("T-592 S5-1: the attach body a shipped Parachute App sends", () => {
  async function uploaded(w: string, name: string, type: string): Promise<string> {
    const form = new FormData();
    form.set("file", new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4])], name, { type }));
    const res = await fetch(api("/storage/upload"), { method: "POST", headers: { authorization: `Bearer ${w}` }, body: form });
    expect(res.status).toBe(201);
    return ((await res.json()) as { path: string }).path;
  }
  const appBody = (path: string, mimeType: string) => ({
    path,
    mimeType,
    original_name: "Owl sketch.png",
    metadata: { name: "Owl sketch.png", width: 640, height: 480 },
  });

  for (const base of ["/notes", "/records"]) {
    test(`POST /api${base}/:id/attachments takes the App's body, metadata and all`, async () => {
      const w = await keys.write();
      const rec = await call(w, "POST", "/records", { body: "has a sketch", path: `T592/app-attach${base.replace("/", "-")}` });
      expect(rec.status).toBe(201);
      const path = await uploaded(w, "Owl sketch.png", "image/png");
      const att = await call(w, "POST", `${base}/${rec.body.id}/attachments`, appBody(path, "image/png"));
      expect({ status: att.status, error: att.body?.error_type ?? null }).toEqual({ status: 201, error: null });
      const listed = await call(w, "GET", `${base}/${rec.body.id}/attachments`);
      const items = Array.isArray(listed.body) ? listed.body : listed.body.attachments;
      expect(items.map((a: { path: string }) => a.path)).toEqual([path]);
    });

    test(`POST /api${base}/:id/attachments: a recording part, as the App's outbox sends it with metadata`, async () => {
      const w = await keys.write();
      const rec = await call(w, "POST", "/records", { body: "a voice note", path: `T592/app-part${base.replace("/", "-")}` });
      const path = await uploaded(w, "voice.m4a", "audio/mp4");
      const att = await call(w, "POST", `${base}/${rec.body.id}/attachments`, {
        path,
        mimeType: "audio/mp4",
        transcribe: false,
        segment_index: 0,
        transcription: { diarize: "auto" },
        metadata: { name: "voice.m4a", seconds: 12 },
      });
      expect({ status: att.status, error: att.body?.error_type ?? null, field: att.body?.field ?? null }).toEqual({ status: 201, error: null, field: null });
    });

    test(`POST /api${base}/:id/attachments still refuses a key no one sends, naming it`, async () => {
      const w = await keys.write();
      const rec = await call(w, "POST", "/records", { body: "typo", path: `T592/app-typo${base.replace("/", "-")}` });
      const path = await uploaded(w, "a.png", "image/png");
      const bad = await call(w, "POST", `${base}/${rec.body.id}/attachments`, { path, mimeType: "image/png", metdata: { name: "a.png" } });
      expect({ status: bad.status, error: bad.body.error_type, field: bad.body.field }).toEqual({ status: 400, error: "unknown_parameter", field: "metdata" });
      const listed = await call(w, "GET", `${base}/${rec.body.id}/attachments`);
      expect(Array.isArray(listed.body) ? listed.body : listed.body.attachments).toEqual([]);
    });
  }

  test("POST /api/records/:id/attachments takes the record word `fields` for the same object", async () => {
    const w = await keys.write();
    const rec = await call(w, "POST", "/records", { body: "fields word", path: "T592/app-attach-fields" });
    const path = await uploaded(w, "b.png", "image/png");
    const att = await call(w, "POST", `/records/${rec.body.id}/attachments`, { path, mimeType: "image/png", fields: { name: "b.png" } });
    expect({ status: att.status, error: att.body?.error_type ?? null }).toEqual({ status: 201, error: null });
  });
});
