import type { Database } from "bun:sqlite";
/**
 * Account-level MCP door (`/account/mcp`).
 *
 * Coverage:
 *   - transport-parity (Accept 406 / CT 415 / parse 400 / notifications 202 /
 *     GET 405 / DELETE 200 / initialize / ping / tools/list);
 *   - auth: missing, wrong Bearer scope, NIP-98 linked user, auto-provision;
 *   - coverage: Bearer/first-admin = all vaults; friend = assigned ∩ installed;
 *     auto-provisioned = empty; read-role still lists + queries;
 *   - create-vault: owner yes, friend no, no token in the tool result;
 *   - query-notes: fan-out attribution + one-vault failure isolation +
 *     vault_not_covered fail-closed; sort/include_content/order_by/offset
 *     forwarded to vault REST;
 *   - grant-access: grant-first creates a key-only user; one-row upsert;
 *     npub argument decodes to hex; friend write can grant their vault, read
 *     cannot; owner unrestricted is a no-op; revoke leaves the user;
 *     list-access is pubkey-shaped;
 *   - create-note / update-note: vault required; write-audience mint;
 *     catalog-hidden below write; PATCH encodes path ids;
 *   - descriptor advertises account_mcp_endpoint (see account-api.test).
 */
import { getVaultOwner } from "../vault-owners.ts";
import { describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { schnorr } from "@noble/curves/secp256k1.js";
import { handleAccountCapabilities } from "../account-api.ts";
import { ACCOUNT_MCP_HOP_TTL_ENV, _resetAccountMcpHopCacheForTests } from "../account-mcp-hop.ts";
import {
  accountMcpProtectedResource,
  challengePrmPath,
  handleAccountMcp,
} from "../account-mcp-http.ts";
import { ACCOUNT_MCP_TOOLS } from "../account-mcp.ts";
import { type GrantCaller, callerCanAdminVault, grantAccess } from "../grant-access.ts";
import { hubDbPath, openHubDb } from "../hub-db.ts";
import { recordTokenMint, revokeTokenByJti, signAccessToken } from "../jwt-sign.ts";
import { NOSTR_AUTH_KIND, type NostrEvent, nostrEventId } from "../nostr-event.ts";
import { NostrReplayCache } from "../nostr-http-auth.ts";
import { bindPubkeyFromHttpAuth, findPubkeyLink } from "../pubkey-links.ts";
import { upsertService } from "../services-manifest.ts";
import { rotateSigningKey } from "../signing-keys.ts";
import { createUser, getUserById, vaultVerbsForUserVault } from "../users.ts";

const ISSUER = "http://127.0.0.1:1939";
const MCP_URL = `${ISSUER}/account/mcp`;
const BOTH_ACCEPT = "application/json, text/event-stream";
const HOST_ADMIN_SCOPE = "parachute:host:admin";
const ACCOUNT_WRITE_SCOPE = "account:self:write";
const ACCOUNT_READ_SCOPE = "account:self:read";
const ACCOUNT_VAULTS_SCOPE = "account:self:vaults";
const ACCOUNT_VAULTS_UNNARROWED = "account:vaults";

const hexToBytes = (hex: string): Uint8Array => Uint8Array.from(Buffer.from(hex, "hex"));
const bytesToHex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

const OWNER_SECRET = hexToBytes("11".repeat(32));
const OWNER_PUBKEY = bytesToHex(schnorr.getPublicKey(OWNER_SECRET));
const FRIEND_SECRET = hexToBytes("22".repeat(32));
const FRIEND_PUBKEY = bytesToHex(schnorr.getPublicKey(FRIEND_SECRET));
const OTHER_SECRET = hexToBytes("33".repeat(32));
const OTHER_PUBKEY = bytesToHex(schnorr.getPublicKey(OTHER_SECRET));
/** NIP-19 bech32 spelling of OTHER_PUBKEY — what a human-facing client shows. */
const OTHER_NPUB = "npub183e2mk60muy6l98se9xhl6f28p48uux03gwctytrs6aj2dw8kxcsw0rcm2";

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function signEvent(
  secret: Uint8Array,
  parts: { created_at?: number; kind?: number; tags?: string[][]; content?: string },
): NostrEvent {
  const unsigned = {
    pubkey: bytesToHex(schnorr.getPublicKey(secret)),
    created_at: parts.created_at ?? Math.floor(Date.now() / 1000),
    kind: parts.kind ?? NOSTR_AUTH_KIND,
    tags: parts.tags ?? [],
    content: parts.content ?? "",
  };
  const id = nostrEventId(unsigned);
  const sig = bytesToHex(schnorr.sign(hexToBytes(id), secret));
  return { ...unsigned, id, sig };
}

function nostrHeader(event: NostrEvent): string {
  return `Nostr ${Buffer.from(JSON.stringify(event), "utf8").toString("base64url")}`;
}

function rpc(
  method: string,
  params?: Record<string, unknown>,
  id: number | string | null = 1,
): unknown {
  return { jsonrpc: "2.0", id, method, ...(params ? { params } : {}) };
}

/** A NIP-98-shaped GrantCaller for the `member`-role principal under test. */
function memberCaller(userId: string, pubkey: string): GrantCaller {
  return { userId, isHubAdmin: false, authKind: "nostr", pubkey, via: "mcp", grant: null };
}

/** The v22 attribution columns on one `user_vaults` row. */
function readGrantAttribution(
  db: Database,
  userId: string,
  vaultName: string,
): Record<string, unknown> | null {
  return (
    db
      .query<Record<string, unknown>, [string, string]>(
        `SELECT granted_by_user_id, granted_by_pubkey, granted_via
           FROM user_vaults WHERE user_id = ? AND vault_name = ?`,
      )
      .get(userId, vaultName) ?? null
  );
}

function vaultCreateJson(name: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    ...extra,
    name,
    token: `hubjwt.${name}.access`,
    paths: {
      vault_dir: `/home/test/.parachute/vault/${name}`,
      vault_db: `/home/test/.parachute/vault/${name}/vault.db`,
      vault_config: `/home/test/.parachute/vault/${name}/config.yaml`,
    },
    set_as_default: false,
  });
}

interface Harness {
  db: Database;
  dir: string;
  manifestPath: string;
  ownerId: string;
  friendId: string;
  replay: NostrReplayCache;
  cleanup: () => void;
}

async function makeHarness(vaultNames: string[] = ["beta", "personal"]): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), "phub-account-mcp-"));
  const db = openHubDb(hubDbPath(dir));
  rotateSigningKey(db);
  const manifestPath = join(dir, "services.json");
  const paths = vaultNames.map((n) => `/vault/${n}`);
  writeFileSync(
    manifestPath,
    JSON.stringify({
      services: [
        { name: "parachute-vault", port: 4101, paths, health: "/health", version: "0.4.2" },
      ],
    }),
  );
  const owner = await createUser(db, "owner", "correct-horse-battery-staple", {
    passwordChanged: true,
  });
  const friend = await createUser(db, "alice", "correct-horse-battery-staple", {
    allowMulti: true,
    passwordChanged: true,
    assignedVaults: ["beta"],
  });
  const now = new Date();
  bindPubkeyFromHttpAuth(db, {
    userId: owner.id,
    pubkey: OWNER_PUBKEY,
    proofEvent: "{}",
    proofEventId: "a".repeat(64),
    label: "test",
    now,
  });
  bindPubkeyFromHttpAuth(db, {
    userId: friend.id,
    pubkey: FRIEND_PUBKEY,
    proofEvent: "{}",
    proofEventId: "b".repeat(64),
    label: "test",
    now,
  });
  return {
    db,
    dir,
    manifestPath,
    ownerId: owner.id,
    friendId: friend.id,
    replay: new NostrReplayCache(),
    cleanup: () => {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function bearer(h: Harness, scopes: string[], sub?: string): Promise<string> {
  const minted = await signAccessToken(h.db, {
    sub: sub ?? h.ownerId,
    scopes,
    audience: "account",
    clientId: "parachute-hub-spa",
    issuer: ISSUER,
    ttlSeconds: 600,
  });
  return minted.token;
}

function jwtScope(req: Request): string {
  const parts = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "").split(".");
  try {
    const payload = JSON.parse(Buffer.from(parts[1] ?? "", "base64url").toString()) as {
      scope?: string;
    };
    return payload.scope ?? "";
  } catch {
    return "";
  }
}

/**
 * What a vault (T-700 K-8) calls at the minted level: what it lists (its tools, and the old names Prism's allowlists
 * still name), and the old names it no longer lists but still runs.
 */
const PRISM_LISTED_OLD = ["query-notes", "list-tags", "find-path", "request-attachment-download", "create-note", "update-note", "delete-note"];

function callableForMintedScope(scope: string): { listed: string[]; old: string[] } {
  const verb = scope.includes(":admin") ? "admin" : scope.includes(":write") ? "write" : "read";
  const read = ["query-records", "list-types", "vault-info", "doctor", "read-attachment", "attachment-url", "query-notes", "list-tags", "find-path", "request-attachment-download"];
  const write = [...read, "create-record", "update-record", "delete-record", "manage-types", "add-attachment", "create-note", "update-note", "delete-note"];
  const admin = [...write, "update-vault", "manage-keys"];
  const oldWrite = ["request-attachment-upload"];
  const oldAdmin = [...oldWrite, "manage-token", "update-tag", "delete-tag", "rename-tag", "merge-tags", "prune-schema"];
  return verb === "admin" ? { listed: admin, old: oldAdmin } : verb === "write" ? { listed: write, old: oldWrite } : { listed: read, old: [] };
}

function toolsForMintedScope(scope: string): Array<{
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}> {
  return callableForMintedScope(scope).listed.map((name) => ({
    name,
    // the vault marks an old name it still lists (core mcp-short.ts aliasDescription, mcp-records.ts noteAliasDescription)
    description: PRISM_LISTED_OLD.includes(name) ? "Deprecated (gone in 1.0): use the record tool." : `${name} (vault MCP)`,
    inputSchema: {
      type: "object",
      properties:
        name === "query-notes" || name === "query-records"
          ? {
              search: { type: "string" },
              sort: { type: "string" },
              include_content: { type: "boolean" },
              order_by: { type: "string" },
              cursor: { type: "string" },
            }
          : {},
    },
  }));
}

function jsonRpcOk(value: unknown): Response {
  return Response.json({ jsonrpc: "2.0", id: 1, result: value });
}

function mcpTextResult(payload: unknown): Response {
  return jsonRpcOk({ content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] });
}

interface VaultMcpCall {
  url: string;
  method: string;
  rpc: { method?: string; params?: { name?: string; arguments?: Record<string, unknown> } };
  scope: string;
  vault: string;
}

async function routeVaultMcp(
  input: string | URL | Request,
  init: RequestInit | undefined,
  hooks: {
    onList?: (call: VaultMcpCall) => unknown | Response | Promise<unknown | Response>;
    onCall?: (call: VaultMcpCall) => unknown | Response | Promise<unknown | Response>;
    onRequest?: (call: VaultMcpCall) => void;
  } = {},
): Promise<Response> {
  const req = input instanceof Request ? input : new Request(String(input), init);
  const url = req.url;
  let rpc: VaultMcpCall["rpc"] = {};
  try {
    rpc = JSON.parse(await req.text()) as VaultMcpCall["rpc"];
  } catch {
    rpc = {};
  }
  const call: VaultMcpCall = {
    url,
    method: req.method,
    rpc,
    scope: jwtScope(req),
    vault: url.match(/\/vault\/([^/]+)\/mcp/)?.[1] ?? "",
  };
  hooks.onRequest?.(call);
  if (rpc.method === "tools/list") {
    const custom = await hooks.onList?.(call);
    if (custom instanceof Response) return custom;
    if (custom !== undefined) return jsonRpcOk(custom);
    return jsonRpcOk({ tools: toolsForMintedScope(call.scope) });
  }
  if (rpc.method === "tools/call") {
    const custom = await hooks.onCall?.(call);
    if (custom instanceof Response) return custom;
    if (custom !== undefined) {
      if (custom && typeof custom === "object" && "content" in custom) return jsonRpcOk(custom);
      return mcpTextResult(custom);
    }
    // As a vault answers (core mcp-surface.ts callableTool): a name it can't call at the minted level is unknown.
    const name = rpc.params?.name ?? "";
    const can = callableForMintedScope(call.scope);
    if (!can.listed.includes(name) && !can.old.includes(name)) {
      const structuredContent = { error_type: "unknown_tool", message: `Unknown tool: ${name}` };
      return jsonRpcOk({ isError: true, content: [{ type: "text", text: JSON.stringify(structuredContent) }], structuredContent });
    }
    if (name === "query-notes" || name === "query-records") return mcpTextResult([]);
    return mcpTextResult({ ok: true });
  }
  return new Response("not mcp", { status: 404 });
}

function mcpDeps(
  h: Harness,
  extra: {
    fetchImpl?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
    runCommand?: (
      cmd: readonly string[],
    ) => Promise<{ exitCode: number; stdout: string; stderr: string }>;
    autoProvisionEnv?: string;
  } = {},
) {
  return {
    db: h.db,
    issuer: ISSUER,
    manifestPath: h.manifestPath,
    replay: h.replay,
    fetchImpl: extra.fetchImpl ?? ((input, init) => routeVaultMcp(input, init)),
    ...(extra.runCommand ? { runCommand: extra.runCommand } : {}),
  };
}

function nostrReq(
  secret: Uint8Array,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): Request {
  const encoded = JSON.stringify(body);
  const bytes = new TextEncoder().encode(encoded);
  const event = signEvent(secret, {
    content: `${Date.now()}-${Math.random()}`,
    tags: [
      ["u", MCP_URL],
      ["method", "POST"],
      ["payload", sha256Hex(bytes)],
    ],
  });
  return new Request(MCP_URL, {
    method: "POST",
    headers: {
      authorization: nostrHeader(event),
      accept: BOTH_ACCEPT,
      "content-type": "application/json",
      ...extraHeaders,
    },
    body: encoded,
  });
}

function bearerReq(token: string | null, body: unknown, init: RequestInit = {}): Request {
  const headers = new Headers(init.headers);
  if (!headers.has("accept")) headers.set("accept", BOTH_ACCEPT);
  if (!headers.has("content-type")) headers.set("content-type", "application/json");
  if (token) headers.set("authorization", `Bearer ${token}`);
  return new Request(MCP_URL, {
    method: "POST",
    ...init,
    headers,
    body: JSON.stringify(body),
  });
}

function parseTool(rpcBody: { result?: { content?: Array<{ text?: string }> } }): unknown {
  const text = rpcBody.result?.content?.[0]?.text;
  if (typeof text !== "string") throw new Error("missing tool text");
  expect(text).not.toMatch(/vault_token|"token":|eyJ/);
  return JSON.parse(text);
}

describe("account MCP — descriptor + PRM", () => {
  test("capabilities descriptor advertises account_mcp_endpoint", async () => {
    const h = await makeHarness();
    try {
      const res = handleAccountCapabilities(
        new Request(`${ISSUER}/.well-known/parachute-account`),
        {
          db: h.db,
          issuer: ISSUER,
        },
      );
      const body = (await res.json()) as { account_mcp_endpoint: string };
      expect(body.account_mcp_endpoint).toBe(MCP_URL);
    } finally {
      h.cleanup();
    }
  });

  test("challengePrmPath follows the request URL (hub#899)", () => {
    expect(challengePrmPath(new Request("http://hub.example.com/mcp"))).toBe(
      "/.well-known/oauth-protected-resource/mcp",
    );
    expect(challengePrmPath(new Request("http://hub.example.com/mcp/"))).toBe(
      "/.well-known/oauth-protected-resource/mcp",
    );
    expect(challengePrmPath(new Request("http://hub.example.com/account/mcp"))).toBe(
      "/.well-known/oauth-protected-resource/account/mcp",
    );
    expect(challengePrmPath(new Request("http://hub.example.com/account/mcp?x=1"))).toBe(
      "/.well-known/oauth-protected-resource/account/mcp",
    );
  });

  test("unauthed handleAccountMcp at /mcp names the root PRM (hub#899)", async () => {
    const h = await makeHarness();
    try {
      const res = await handleAccountMcp(
        new Request("http://hub.example.com/mcp", {
          method: "POST",
          headers: { accept: BOTH_ACCEPT, "content-type": "application/json" },
          body: JSON.stringify(rpc("initialize")),
        }),
        mcpDeps(h),
      );
      expect(res.status).toBe(401);
      const challenge = res.headers.get("www-authenticate") ?? "";
      expect(challenge).toContain("/.well-known/oauth-protected-resource/mcp");
      expect(challenge).not.toContain("/.well-known/oauth-protected-resource/account/mcp");
    } finally {
      h.cleanup();
    }
  });

  test("PRM names the account-MCP resource and account:vaults", async () => {
    const res = accountMcpProtectedResource(ISSUER);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      resource: string;
      authorization_servers: string[];
      scopes_supported: string[];
    };
    expect(body.resource).toBe(MCP_URL);
    expect(body.authorization_servers).toEqual([ISSUER]);
    expect(body.scopes_supported).toEqual([ACCOUNT_VAULTS_UNNARROWED]);
  });
});

describe("account MCP — transport", () => {
  test("401 with no Authorization, RFC 9728 challenge", async () => {
    const h = await makeHarness();
    try {
      const res = await handleAccountMcp(bearerReq(null, rpc("initialize")), mcpDeps(h));
      expect(res.status).toBe(401);
      const challenge = res.headers.get("www-authenticate") ?? "";
      expect(challenge).toContain("resource_metadata=");
      expect(challenge).toContain("/.well-known/oauth-protected-resource/account/mcp");
      expect(res.headers.get("access-control-allow-origin")).toBe("*");
    } finally {
      h.cleanup();
    }
  });

  test("403 Bearer without account-vaults or host:admin", async () => {
    const h = await makeHarness();
    try {
      const token = await bearer(h, ["vault:beta:read"]);
      const res = await handleAccountMcp(bearerReq(token, rpc("initialize")), mcpDeps(h));
      expect(res.status).toBe(403);
      const body = (await res.json()) as { error: string };
      expect(body.error).toBe("insufficient_scope");
      const challenge = res.headers.get("www-authenticate") ?? "";
      expect(challenge).toContain(`scope="${ACCOUNT_VAULTS_UNNARROWED}"`);
    } finally {
      h.cleanup();
    }
  });

  test("403 Bearer account:self:read — REST read is not an MCP credential", async () => {
    const h = await makeHarness();
    try {
      const token = await bearer(h, [ACCOUNT_READ_SCOPE]);
      const res = await handleAccountMcp(bearerReq(token, rpc("initialize")), mcpDeps(h));
      expect(res.status).toBe(403);
      const challenge = res.headers.get("www-authenticate") ?? "";
      expect(challenge).toContain(`scope="${ACCOUNT_VAULTS_UNNARROWED}"`);
    } finally {
      h.cleanup();
    }
  });

  test("401 Bearer account-vaults with a vault audience", async () => {
    const h = await makeHarness();
    try {
      const minted = await signAccessToken(h.db, {
        sub: h.ownerId,
        scopes: [ACCOUNT_VAULTS_SCOPE],
        audience: "vault.beta",
        clientId: "parachute-hub-spa",
        issuer: ISSUER,
        ttlSeconds: 600,
      });
      const res = await handleAccountMcp(bearerReq(minted.token, rpc("initialize")), mcpDeps(h));
      expect(res.status).toBe(401);
    } finally {
      h.cleanup();
    }
  });

  test("406 unless Accept lists both json and event-stream", async () => {
    const h = await makeHarness();
    try {
      const token = await bearer(h, [ACCOUNT_VAULTS_SCOPE]);
      const res = await handleAccountMcp(
        bearerReq(token, rpc("ping"), { headers: { accept: "application/json" } }),
        mcpDeps(h),
      );
      expect(res.status).toBe(406);
    } finally {
      h.cleanup();
    }
  });

  test("415 unless Content-Type is json", async () => {
    const h = await makeHarness();
    try {
      const token = await bearer(h, [ACCOUNT_VAULTS_SCOPE]);
      const res = await handleAccountMcp(
        bearerReq(token, rpc("ping"), { headers: { "content-type": "text/plain" } }),
        mcpDeps(h),
      );
      expect(res.status).toBe(415);
    } finally {
      h.cleanup();
    }
  });

  test("GET is 405 after auth; DELETE is 200", async () => {
    const h = await makeHarness();
    try {
      const token = await bearer(h, [ACCOUNT_VAULTS_SCOPE]);
      const get = await handleAccountMcp(
        new Request(MCP_URL, {
          method: "GET",
          headers: { authorization: `Bearer ${token}` },
        }),
        mcpDeps(h),
      );
      expect(get.status).toBe(405);
      const del = await handleAccountMcp(
        new Request(MCP_URL, {
          method: "DELETE",
          headers: { authorization: `Bearer ${token}` },
        }),
        mcpDeps(h),
      );
      expect(del.status).toBe(200);
    } finally {
      h.cleanup();
    }
  });

  test("notification-only POST is 202", async () => {
    const h = await makeHarness();
    try {
      const token = await bearer(h, [ACCOUNT_VAULTS_SCOPE]);
      const res = await handleAccountMcp(
        bearerReq(token, { jsonrpc: "2.0", method: "notifications/initialized" }),
        mcpDeps(h),
      );
      expect(res.status).toBe(202);
    } finally {
      h.cleanup();
    }
  });

  test("OPTIONS preflight is 204 with MCP headers", async () => {
    const h = await makeHarness();
    try {
      const res = await handleAccountMcp(new Request(MCP_URL, { method: "OPTIONS" }), mcpDeps(h));
      expect(res.status).toBe(204);
      expect(res.headers.get("access-control-allow-headers")).toContain("Mcp-Protocol-Version");
    } finally {
      h.cleanup();
    }
  });
});

describe("account MCP — initialize + tools", () => {
  test("Bearer account:self:vaults initializes and lists the account-MCP tools", async () => {
    const h = await makeHarness();
    try {
      const token = await bearer(h, [ACCOUNT_VAULTS_SCOPE]);
      const init = await handleAccountMcp(
        bearerReq(token, rpc("initialize", { protocolVersion: "2025-11-25" })),
        mcpDeps(h),
      );
      expect(init.status).toBe(200);
      const initBody = (await init.json()) as {
        result: { serverInfo: { name: string; version: string }; protocolVersion: string; instructions?: string };
      };
      expect(initBody.result.serverInfo.name).toBe("parachute-account");
      expect(initBody.result.serverInfo.version).toBe((await import("../../package.json")).default.version);
      expect(initBody.result.protocolVersion).toBe("2025-11-25");
      // the connect brief is about the person's vaults, not tool plumbing (T-476; vault-words.test.ts has the rest)
      expect(initBody.result.instructions).toMatch(/It goes in the main vault, personal,/);

      const listed = await handleAccountMcp(bearerReq(token, rpc("tools/list")), mcpDeps(h));
      const listBody = (await listed.json()) as {
        result: {
          tools: Array<{
            name: string;
            description?: string;
            inputSchema?: { properties?: Record<string, unknown>; required?: string[] };
          }>;
        };
      };
      const names = listBody.result.tools.map((t) => t.name);
      // every hub tool but the two made only with the person's own key (sharing; account-mcp.ts `signedByThePerson`)
      const keyOnly = ["invite-to-vault", "take-back-invite"];
      for (const n of ACCOUNT_MCP_TOOLS.map((t) => t.name).filter((n) => !keyOnly.includes(n))) expect(names).toContain(n);
      for (const n of keyOnly) expect(names).not.toContain(n);
      expect(names).toContain("query-records");
      expect(names).toContain("create-record");
      expect(names).toContain("delete-record");
      expect(names).toContain("list-types");
      expect(names).toContain("manage-keys");
      expect(names[0]).toBe("list-vaults");
      const qn = listBody.result.tools.find((t) => t.name === "query-records");
      expect(qn?.inputSchema?.properties).toHaveProperty("vault");
      expect(qn?.inputSchema?.required ?? []).not.toContain("vault");
      // T-476: the vault lists add-attachment; this door doesn't (a file goes through the vault the AI connected to).
      expect(listBody.result.tools.map((t) => t.name)).not.toContain("add-attachment");
      // T-592: owner write callers see manage-types on the box account door too (Core #230 opened lossless type evolution to write).
      const writeToken = await bearer(h, ["account:self:vaults:personal:write"]);
      const writeListed = await handleAccountMcp(bearerReq(writeToken, rpc("tools/list")), mcpDeps(h));
      const writeNames = ((await writeListed.json()) as { result: { tools: Array<{ name: string }> } }).result.tools.map((t) => t.name);
      expect(writeNames).toContain("manage-types");
      expect(writeNames).not.toContain("add-attachment");
      // T-700 K-8: no session's list here carries an old name: the vault leaves most out (its listedTools), and the
      // hub drops the ones it still lists for Prism, which it marks "Deprecated".
      const readToken = await bearer(h, ["account:self:vaults:personal:read"]);
      const readListed = await handleAccountMcp(bearerReq(readToken, rpc("tools/list")), mcpDeps(h));
      const readNames = ((await readListed.json()) as { result: { tools: Array<{ name: string }> } }).result.tools.map((t) => t.name);
      for (const n of ["request-attachment-upload", "manage-token", "prune-schema", "update-tag", "merge-tags", ...PRISM_LISTED_OLD]) {
        expect(writeNames).not.toContain(n);
        expect(names).not.toContain(n);
        expect(readNames).not.toContain(n);
      }
      // The catalog caveat is said once, on list-vaults, not on every proxied tool (the writer-list budget).
      expect(listBody.result.tools.find((t) => t.name === "list-vaults")?.description).toMatch(/Catalog caveat/);
      expect(qn?.description).not.toMatch(/Catalog caveat/);
      const del = listBody.result.tools.find((t) => t.name === "delete-record");
      expect(del?.inputSchema?.required).toContain("vault");
    } finally {
      h.cleanup();
    }
  });

  test("NIP-98 first-admin initializes", async () => {
    const h = await makeHarness();
    try {
      const res = await handleAccountMcp(nostrReq(OWNER_SECRET, rpc("initialize")), mcpDeps(h));
      expect(res.status).toBe(200);
    } finally {
      h.cleanup();
    }
  });
});

describe("account MCP — list-vaults coverage", () => {
  test("Bearer host:admin lists every installed vault", async () => {
    const h = await makeHarness();
    try {
      const token = await bearer(h, [HOST_ADMIN_SCOPE]);
      const res = await handleAccountMcp(
        bearerReq(token, rpc("tools/call", { name: "list-vaults", arguments: {} })),
        mcpDeps(h),
      );
      const payload = parseTool(
        (await res.json()) as { result: { content: Array<{ text: string }> } },
      ) as {
        covered: string;
        vaults: Array<{ name: string }>;
      };
      expect(payload.covered).toBe("all");
      expect(payload.vaults.map((v) => v.name).sort()).toEqual(["beta", "personal"]);
    } finally {
      h.cleanup();
    }
  });

  test("NIP-98 first-admin lists every installed vault", async () => {
    const h = await makeHarness();
    try {
      const res = await handleAccountMcp(
        nostrReq(OWNER_SECRET, rpc("tools/call", { name: "list-vaults", arguments: {} })),
        mcpDeps(h),
      );
      const payload = parseTool(
        (await res.json()) as { result: { content: Array<{ text: string }> } },
      ) as {
        covered: string;
        vaults: Array<{ name: string }>;
      };
      expect(payload.covered).toBe("all");
      expect(payload.vaults.map((v) => v.name).sort()).toEqual(["beta", "personal"]);
    } finally {
      h.cleanup();
    }
  });

  test("NIP-98 friend lists only assigned vaults", async () => {
    const h = await makeHarness();
    try {
      const res = await handleAccountMcp(
        nostrReq(FRIEND_SECRET, rpc("tools/call", { name: "list-vaults", arguments: {} })),
        mcpDeps(h),
      );
      expect(res.status).toBe(200);
      const payload = parseTool(
        (await res.json()) as { result: { content: Array<{ text: string }> } },
      ) as {
        covered: string;
        vaults: Array<{ name: string }>;
      };
      expect(payload.covered).toBe("listed");
      expect(payload.vaults.map((v) => v.name)).toEqual(["beta"]);
    } finally {
      h.cleanup();
    }
  });

  test("auto-provisioned key lists nothing", async () => {
    const h = await makeHarness();
    const prev = process.env.PARACHUTE_NOSTR_AUTO_PROVISION;
    process.env.PARACHUTE_NOSTR_AUTO_PROVISION = "1";
    try {
      const res = await handleAccountMcp(
        nostrReq(OTHER_SECRET, rpc("tools/call", { name: "list-vaults", arguments: {} })),
        mcpDeps(h),
      );
      expect(res.status).toBe(200);
      const payload = parseTool(
        (await res.json()) as { result: { content: Array<{ text: string }> } },
      ) as {
        covered: string;
        vaults: Array<{ name: string }>;
      };
      expect(payload.covered).toBe("listed");
      expect(payload.vaults).toEqual([]);
    } finally {
      if (prev === undefined) Reflect.deleteProperty(process.env, "PARACHUTE_NOSTR_AUTO_PROVISION");
      else process.env.PARACHUTE_NOSTR_AUTO_PROVISION = prev;
      h.cleanup();
    }
  });
});

describe("account MCP — create-vault", () => {
  test("NIP-98 first-admin can create; result has no token", async () => {
    const h = await makeHarness(["default"]);
    try {
      const runCommand = async () => {
        upsertService(
          {
            name: "parachute-vault",
            port: 4101,
            paths: ["/vault/default", "/vault/work"],
            health: "/health",
            version: "0.4.2",
          },
          h.manifestPath,
        );
        return { exitCode: 0, stdout: vaultCreateJson("work"), stderr: "" };
      };
      const res = await handleAccountMcp(
        nostrReq(
          OWNER_SECRET,
          rpc("tools/call", { name: "create-vault", arguments: { name: "work" } }),
        ),
        mcpDeps(h, { runCommand }),
      );
      expect(res.status).toBe(200);
      const payload = parseTool(
        (await res.json()) as { result: { content: Array<{ text: string }> } },
      ) as Record<string, unknown>;
      expect(payload.name).toBe("work");
      expect(payload.url).toBe(`${ISSUER}/vault/work`);
      expect(payload.vault_token).toBeUndefined();
      expect(payload.token).toBeUndefined();
      const raw = JSON.stringify(payload);
      expect(raw).not.toContain("hubjwt");
      expect(getVaultOwner(h.db, "work")).toBe(h.ownerId);
    } finally {
      h.cleanup();
    }
  });

  test("NIP-98 friend cannot create", async () => {
    const h = await makeHarness();
    try {
      const res = await handleAccountMcp(
        nostrReq(
          FRIEND_SECRET,
          rpc("tools/call", { name: "create-vault", arguments: { name: "work" } }),
        ),
        mcpDeps(h),
      );
      const body = (await res.json()) as {
        result?: { isError?: boolean; content?: Array<{ text?: string }> };
      };
      expect(body.result?.isError).toBe(true);
      expect(body.result?.content?.[0]?.text).toMatch(/Unknown tool: create-vault/);
      expect((body.result as { structuredContent?: { error_type?: string } } | undefined)?.structuredContent?.error_type).toBe("unknown_tool");
    } finally {
      h.cleanup();
    }
  });

  test("Bearer account:self:vaults can create; still no token in the tool result", async () => {
    const h = await makeHarness(["default"]);
    try {
      const token = await bearer(h, [ACCOUNT_VAULTS_SCOPE]);
      const runCommand = async () => {
        upsertService(
          {
            name: "parachute-vault",
            port: 4101,
            paths: ["/vault/default", "/vault/work"],
            health: "/health",
            version: "0.4.2",
          },
          h.manifestPath,
        );
        return { exitCode: 0, stdout: vaultCreateJson("work"), stderr: "" };
      };
      const res = await handleAccountMcp(
        bearerReq(token, rpc("tools/call", { name: "create-vault", arguments: { name: "work" } })),
        mcpDeps(h, { runCommand }),
      );
      const payload = parseTool(
        (await res.json()) as { result: { content: Array<{ text: string }> } },
      ) as Record<string, unknown>;
      expect(payload.name).toBe("work");
      expect(payload.vault_token).toBeUndefined();
    } finally {
      h.cleanup();
    }
  });

  test("existing name is vault_taken", async () => {
    const h = await makeHarness(["work"]);
    try {
      const token = await bearer(h, [ACCOUNT_VAULTS_SCOPE]);
      const res = await handleAccountMcp(
        bearerReq(token, rpc("tools/call", { name: "create-vault", arguments: { name: "work" } })),
        mcpDeps(h),
      );
      const body = (await res.json()) as { result?: { isError?: boolean; structuredContent?: { error_type?: string } } };
      expect(body.result?.structuredContent?.error_type).toBe("vault_taken");
    } finally {
      h.cleanup();
    }
  });

  test("optional description is trimmed, passed to provisionVault, and returned (T-573)", async () => {
    const h = await makeHarness(["default"]);
    try {
      const token = await bearer(h, [ACCOUNT_VAULTS_SCOPE]);
      const seenCmds: Array<readonly string[]> = [];
      const runCommand = async (cmd: readonly string[]) => {
        seenCmds.push(cmd);
        upsertService(
          {
            name: "parachute-vault",
            port: 4101,
            paths: ["/vault/default", "/vault/garden"],
            health: "/health",
            version: "0.9.1",
          },
          h.manifestPath,
        );
        // The CLI echoes the description it stored, as `parachute-vault create --json` does.
        return { exitCode: 0, stdout: vaultCreateJson("garden", { description: "Seasonal planting notes and seed inventory." }), stderr: "" };
      };
      const res = await handleAccountMcp(
        bearerReq(
          token,
          rpc("tools/call", {
            name: "create-vault",
            arguments: { name: "garden", description: "  Seasonal planting notes and seed inventory.  " },
          }),
        ),
        mcpDeps(h, { runCommand }),
      );
      expect(res.status).toBe(200);
      const payload = parseTool(
        (await res.json()) as { result: { content: Array<{ text: string }> } },
      ) as Record<string, unknown>;
      expect(payload).toEqual({
        name: "garden",
        url: `${ISSUER}/vault/garden`,
        description: "Seasonal planting notes and seed inventory.",
      });
      expect(seenCmds).toHaveLength(1);
      expect(seenCmds[0]).toEqual([
        "parachute-vault",
        "create",
        "garden",
        "--json",
        "--description=Seasonal planting notes and seed inventory.",
      ]);
    } finally {
      h.cleanup();
    }
  });

  test("a vault module that drops --description: the vault is made, and create-vault says it has no description (T-573)", async () => {
    const h = await makeHarness(["default"]);
    try {
      const token = await bearer(h, [ACCOUNT_VAULTS_SCOPE]);
      const runCommand = async (_cmd: readonly string[]) => {
        upsertService(
          { name: "parachute-vault", port: 4101, paths: ["/vault/default", "/vault/oldcli"], health: "/health", version: "0.9.0" },
          h.manifestPath,
        );
        return { exitCode: 0, stdout: vaultCreateJson("oldcli"), stderr: "" }; // no `description` echoed back
      };
      const res = await handleAccountMcp(
        bearerReq(token, rpc("tools/call", { name: "create-vault", arguments: { name: "oldcli", description: "Garden notes" } })),
        mcpDeps(h, { runCommand }),
      );
      const body = (await res.json()) as { result?: { isError?: boolean; content?: Array<{ text: string }> } };
      expect(body.result?.isError).toBe(true);
      expect(body.result?.content?.[0]?.text).toContain("without its description");
    } finally {
      h.cleanup();
    }
  });

  test("a description over 10,000 characters is refused before anything runs (T-573)", async () => {
    const h = await makeHarness(["default"]);
    try {
      const token = await bearer(h, [ACCOUNT_VAULTS_SCOPE]);
      let ran = false;
      const res = await handleAccountMcp(
        bearerReq(token, rpc("tools/call", { name: "create-vault", arguments: { name: "long", description: "x".repeat(10_001) } })),
        mcpDeps(h, { runCommand: async () => { ran = true; return { exitCode: 1, stdout: "", stderr: "" }; } }),
      );
      const body = (await res.json()) as { result?: { isError?: boolean; structuredContent?: { error_type?: string } } };
      expect(body.result?.isError).toBe(true);
      expect(body.result?.structuredContent?.error_type).toBe("invalid_description");
      expect(ran).toBe(false);
    } finally {
      h.cleanup();
    }
  });

  test("whitespace-only description is omitted; non-string description is refused with invalid_description (T-573)", async () => {
    const h = await makeHarness(["default"]);
    try {
      const token = await bearer(h, [ACCOUNT_VAULTS_SCOPE]);
      const seenCmds: Array<readonly string[]> = [];
      const runCommand = async (cmd: readonly string[]) => {
        seenCmds.push(cmd);
        upsertService(
          {
            name: "parachute-vault",
            port: 4101,
            paths: ["/vault/default", "/vault/blankdesc"],
            health: "/health",
            version: "0.9.1",
          },
          h.manifestPath,
        );
        return { exitCode: 0, stdout: vaultCreateJson("blankdesc"), stderr: "" };
      };

      for (const bad of [123, null, true, { text: "no" }, ["no"]]) {
        const res = await handleAccountMcp(
          bearerReq(token, rpc("tools/call", { name: "create-vault", arguments: { name: "bad", description: bad } })),
          mcpDeps(h, { runCommand }),
        );
        const body = (await res.json()) as { result?: { isError?: boolean; structuredContent?: { error_type?: string } } };
        expect(body.result?.isError).toBe(true);
        expect(body.result?.structuredContent?.error_type).toBe("invalid_description");
      }
      expect(seenCmds).toHaveLength(0);

      const blankRes = await handleAccountMcp(
        bearerReq(token, rpc("tools/call", { name: "create-vault", arguments: { name: "blankdesc", description: "   " } })),
        mcpDeps(h, { runCommand }),
      );
      const blankPayload = parseTool(
        (await blankRes.json()) as { result: { content: Array<{ text: string }> } },
      ) as Record<string, unknown>;
      expect(blankPayload).toEqual({ name: "blankdesc", url: `${ISSUER}/vault/blankdesc` });
      expect(seenCmds).toEqual([["parachute-vault", "create", "blankdesc", "--json"]]);
    } finally {
      h.cleanup();
    }
  });
});

describe("account MCP — query-notes", () => {
  test("fans out with per-vault attribution; one failure is isolated", async () => {
    const h = await makeHarness();
    try {
      const token = await bearer(h, [HOST_ADMIN_SCOPE]);
      const fetchImpl = (input: string | URL | Request, init?: RequestInit) =>
        routeVaultMcp(input, init, {
          onCall: ({ vault, rpc }) => {
            if (rpc.params?.name !== "query-notes") return undefined;
            if (vault === "personal") throw new Error("personal is down");
            return [{ id: "n-beta" }];
          },
        });
      const res = await handleAccountMcp(
        bearerReq(
          token,
          rpc("tools/call", { name: "query-notes", arguments: { search: "hello" } }),
        ),
        mcpDeps(h, { fetchImpl }),
      );
      const payload = parseTool(
        (await res.json()) as { result: { content: Array<{ text: string }> } },
      ) as {
        vaults_queried: string[];
        results: Array<{ vault: string; notes?: unknown; error?: string }>;
      };
      expect(payload.vaults_queried.sort()).toEqual(["beta", "personal"]);
      const byVault = Object.fromEntries(payload.results.map((r) => [r.vault, r]));
      expect(byVault.beta?.notes).toEqual([{ id: "n-beta" }]);
      expect(byVault.personal?.error).toMatch(/personal is down/);
    } finally {
      h.cleanup();
    }
  });

  // T-407: query-records is 0.9's name for query-notes; the account door fans it out the same way, in record words.
  test("query-records fans out too, each vault called by that name and answered under `records`", async () => {
    const h = await makeHarness();
    try {
      const token = await bearer(h, [HOST_ADMIN_SCOPE]);
      const called: string[] = [];
      const fetchImpl = (input: string | URL | Request, init?: RequestInit) =>
        routeVaultMcp(input, init, {
          onCall: ({ vault, rpc }) => {
            called.push(`${vault}:${rpc.params?.name}`);
            return [{ id: `r-${vault}` }];
          },
        });
      const res = await handleAccountMcp(
        bearerReq(
          token,
          rpc("tools/call", { name: "query-records", arguments: { search: "hello" } }),
        ),
        mcpDeps(h, { fetchImpl }),
      );
      const payload = parseTool(
        (await res.json()) as { result: { content: Array<{ text: string }> } },
      ) as {
        vaults_queried: string[];
        results: Array<{ vault: string; records?: unknown; notes?: unknown }>;
      };
      expect(payload.vaults_queried.sort()).toEqual(["beta", "personal"]);
      expect(called.sort()).toEqual(["beta:query-records", "personal:query-records"]);
      const byVault = Object.fromEntries(payload.results.map((r) => [r.vault, r]));
      expect(byVault.beta?.records).toEqual([{ id: "r-beta" }]);
      expect(byVault.beta?.notes).toBeUndefined();
    } finally {
      h.cleanup();
    }
  });

  test("friend targeting an unassigned vault is vault_not_covered", async () => {
    const h = await makeHarness();
    try {
      const res = await handleAccountMcp(
        nostrReq(
          FRIEND_SECRET,
          rpc("tools/call", { name: "query-notes", arguments: { vault: "personal" } }),
        ),
        mcpDeps(h),
      );
      const body = (await res.json()) as { result?: { isError?: boolean; structuredContent?: { error_type?: string } } };
      expect(body.result?.structuredContent?.error_type).toBe("vault_not_covered");
    } finally {
      h.cleanup();
    }
  });

  test("forwards sort/include_content/cursor as MCP arguments, not REST query params", async () => {
    const h = await makeHarness();
    try {
      const seen: Array<Record<string, unknown> | undefined> = [];
      const urls: string[] = [];
      const fetchImpl = (input: string | URL | Request, init?: RequestInit) =>
        routeVaultMcp(input, init, {
          onRequest: ({ url, rpc }) => {
            if (rpc.method === "tools/call") urls.push(url);
          },
          onCall: ({ rpc }) => {
            seen.push(rpc.params?.arguments);
            return [{ id: "n-beta" }];
          },
        });
      const res = await handleAccountMcp(
        nostrReq(
          FRIEND_SECRET,
          rpc("tools/call", {
            name: "query-notes",
            arguments: {
              vault: "beta",
              sort: "desc",
              include_content: true,
              order_by: "updated_at",
              offset: 2,
              limit: 3,
              cursor: "",
            },
          }),
        ),
        mcpDeps(h, { fetchImpl }),
      );
      expect(res.status).toBe(200);
      expect(urls).toHaveLength(1);
      expect(urls[0]).toContain("/vault/beta/mcp");
      expect(urls[0]).not.toContain("/api/notes");
      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatchObject({
        sort: "desc",
        include_content: true,
        order_by: "updated_at",
        offset: 2,
        limit: 3,
        cursor: "",
      });
      expect(seen[0]).not.toHaveProperty("vault");
    } finally {
      h.cleanup();
    }
  });

  test("does not allowlist sort — unknown values ride through to vault MCP", async () => {
    const h = await makeHarness();
    try {
      const seen: Array<Record<string, unknown> | undefined> = [];
      const fetchImpl = (input: string | URL | Request, init?: RequestInit) =>
        routeVaultMcp(input, init, {
          onCall: ({ rpc }) => {
            seen.push(rpc.params?.arguments);
            return [];
          },
        });
      await handleAccountMcp(
        nostrReq(
          FRIEND_SECRET,
          rpc("tools/call", {
            name: "query-notes",
            arguments: { vault: "beta", sort: "newest" },
          }),
        ),
        mcpDeps(h, { fetchImpl }),
      );
      expect(seen).toHaveLength(1);
      expect(seen[0]?.sort).toBe("newest");
    } finally {
      h.cleanup();
    }
  });

  test("tools/list advertises live query-notes schema plus injected vault", async () => {
    const h = await makeHarness();
    try {
      const token = await bearer(h, [HOST_ADMIN_SCOPE]);
      const listed = await handleAccountMcp(bearerReq(token, rpc("tools/list")), mcpDeps(h));
      const listBody = (await listed.json()) as {
        result: {
          tools: Array<{
            name: string;
            description?: string;
            inputSchema?: { properties?: Record<string, unknown>; required?: string[] };
          }>;
        };
      };
      const qn = listBody.result.tools.find((t) => t.name === "query-records");
      expect(qn?.inputSchema?.properties).toHaveProperty("sort");
      expect(qn?.inputSchema?.properties).toHaveProperty("include_content");
      expect(qn?.inputSchema?.properties).toHaveProperty("order_by");
      expect(qn?.inputSchema?.properties).toHaveProperty("vault");
      expect(qn?.inputSchema?.required ?? []).not.toContain("vault");
      // The catalog caveat is said once, on list-vaults, not on every proxied tool (the writer-list budget).
      expect(listBody.result.tools.find((t) => t.name === "list-vaults")?.description).toMatch(/Catalog caveat/);
      expect(qn?.description).not.toMatch(/Catalog caveat/);
    } finally {
      h.cleanup();
    }
  });

  test("friend can query their assigned vault", async () => {
    const h = await makeHarness();
    try {
      const fetchImpl = (input: string | URL | Request, init?: RequestInit) =>
        routeVaultMcp(input, init, { onCall: () => [{ id: "n-beta" }] });
      const res = await handleAccountMcp(
        nostrReq(
          FRIEND_SECRET,
          rpc("tools/call", { name: "query-notes", arguments: { vault: "beta" } }),
        ),
        mcpDeps(h, { fetchImpl }),
      );
      const payload = parseTool(
        (await res.json()) as { result: { content: Array<{ text: string }> } },
      ) as {
        vaults_queried: string[];
      };
      expect(payload.vaults_queried).toEqual(["beta"]);
    } finally {
      h.cleanup();
    }
  });
});

describe("account MCP — create-note", () => {
  test("owner forwards JSON-RPC to the named vault with a write-or-higher mint", async () => {
    const h = await makeHarness();
    try {
      const seen: Array<{ url: string; method: string; scope: string; args: unknown }> = [];
      const fetchImpl = (input: string | URL | Request, init?: RequestInit) =>
        routeVaultMcp(input, init, {
          onCall: ({ url, method, scope, rpc }) => {
            seen.push({ url, method, scope, args: rpc.params?.arguments });
            return { id: "n1", path: "Log/hello" };
          },
        });
      const res = await handleAccountMcp(
        nostrReq(
          OWNER_SECRET,
          rpc("tools/call", {
            name: "create-note",
            arguments: { vault: "beta", path: "Log/hello", content: "hi" },
          }),
        ),
        mcpDeps(h, { fetchImpl }),
      );
      const out = parseTool(
        (await res.json()) as { result: { content: Array<{ text: string }> } },
      ) as { id: string };
      expect(out.id).toBe("n1");
      expect(seen).toHaveLength(1);
      expect(seen[0]?.url).toContain("/vault/beta/mcp");
      expect(seen[0]?.url).not.toContain("/api/notes");
      expect(seen[0]?.method).toBe("POST");
      expect(seen[0]?.scope).toMatch(/^vault:beta:(write|admin)$/);
      expect(seen[0]?.args).toEqual({ path: "Log/hello", content: "hi" });
    } finally {
      h.cleanup();
    }
  });

  test("read-role cannot create-note — Unknown tool, no tools/call", async () => {
    const h = await makeHarness();
    const readerSecret = hexToBytes("44".repeat(32));
    const readerPub = bytesToHex(schnorr.getPublicKey(readerSecret));
    const methods: string[] = [];
    try {
      const reader = await createUser(h.db, "reader", "correct-horse-battery-staple", {
        allowMulti: true,
        passwordChanged: true,
        assignedVaults: ["beta"],
        role: "read",
      });
      bindPubkeyFromHttpAuth(h.db, {
        userId: reader.id,
        pubkey: readerPub,
        proofEvent: "{}",
        proofEventId: "d".repeat(64),
        label: "test",
        now: new Date(),
      });
      const res = await handleAccountMcp(
        nostrReq(
          readerSecret,
          rpc("tools/call", {
            name: "create-note",
            arguments: { vault: "beta", content: "nope" },
          }),
        ),
        mcpDeps(h, {
          fetchImpl: (input, init) =>
            routeVaultMcp(input, init, {
              onRequest: ({ rpc }) => methods.push(rpc.method ?? ""),
            }),
        }),
      );
      const body = (await res.json()) as {
        result?: { isError?: boolean; content?: Array<{ text?: string }> };
      };
      expect(body.result?.isError).toBe(true);
      expect(body.result?.content?.[0]?.text).toMatch(/Unknown tool: create-note/);
      expect((body.result as { structuredContent?: { error_type?: string } } | undefined)?.structuredContent?.error_type).toBe("unknown_tool");
      // T-700 K-8: the hub keeps no list of old names; the vault refuses it at the key's level there (read: the stub
      // vault, like a real one, would run it for a write hop).
      expect(methods).toEqual(["tools/list", "tools/call"]);
    } finally {
      h.cleanup();
    }
  });

  test("first-admin Bearer named beta:read cannot create-note on beta", async () => {
    const h = await makeHarness();
    const methods: string[] = [];
    try {
      const token = await bearer(h, ["account:self:vaults:beta:read"], h.ownerId);
      const res = await handleAccountMcp(
        bearerReq(
          token,
          rpc("tools/call", { name: "create-note", arguments: { vault: "beta", content: "nope" } }),
        ),
        mcpDeps(h, {
          fetchImpl: (input, init) =>
            routeVaultMcp(input, init, {
              onRequest: ({ rpc }) => methods.push(rpc.method ?? ""),
            }),
        }),
      );
      const body = (await res.json()) as {
        result?: { isError?: boolean; content?: Array<{ text?: string }> };
      };
      expect(body.result?.isError).toBe(true);
      expect(body.result?.content?.[0]?.text).toMatch(/Unknown tool: create-note/);
      expect((body.result as { structuredContent?: { error_type?: string } } | undefined)?.structuredContent?.error_type).toBe("unknown_tool");
      // T-700 K-8: the hub keeps no list of old names; the vault refuses it at the key's level there (read: the stub
      // vault, like a real one, would run it for a write hop).
      expect(methods).toEqual(["tools/list", "tools/call"]);
    } finally {
      h.cleanup();
    }
  });

  test("friend Bearer named beta:read cannot create-note even with write assignment", async () => {
    const h = await makeHarness();
    const methods: string[] = [];
    try {
      const token = await bearer(h, ["account:self:vaults:beta:read"], h.friendId);
      const res = await handleAccountMcp(
        bearerReq(
          token,
          rpc("tools/call", { name: "create-note", arguments: { vault: "beta", content: "nope" } }),
        ),
        mcpDeps(h, {
          fetchImpl: (input, init) =>
            routeVaultMcp(input, init, {
              onRequest: ({ rpc }) => methods.push(rpc.method ?? ""),
            }),
        }),
      );
      const body = (await res.json()) as {
        result?: { isError?: boolean; content?: Array<{ text?: string }> };
      };
      expect(body.result?.isError).toBe(true);
      expect(body.result?.content?.[0]?.text).toMatch(/Unknown tool: create-note/);
      expect((body.result as { structuredContent?: { error_type?: string } } | undefined)?.structuredContent?.error_type).toBe("unknown_tool");
      // T-700 K-8: the hub keeps no list of old names; the vault refuses it at the key's level there (read: the stub
      // vault, like a real one, would run it for a write hop).
      expect(methods).toEqual(["tools/list", "tools/call"]);
    } finally {
      h.cleanup();
    }
  });

  test("friend NIP-98 write-role can create-note on the assigned vault", async () => {
    const h = await makeHarness();
    try {
      const seen: string[] = [];
      const fetchImpl = (input: string | URL | Request, init?: RequestInit) =>
        routeVaultMcp(input, init, {
          onCall: ({ scope }) => {
            seen.push(scope);
            return { id: "n-friend" };
          },
        });
      const res = await handleAccountMcp(
        nostrReq(
          FRIEND_SECRET,
          rpc("tools/call", {
            name: "create-note",
            arguments: { vault: "beta", content: "from friend" },
          }),
        ),
        mcpDeps(h, { fetchImpl }),
      );
      const out = parseTool(
        (await res.json()) as { result: { content: Array<{ text: string }> } },
      ) as { id: string };
      expect(out.id).toBe("n-friend");
      expect(seen).toEqual(["vault:beta:admin"]);
    } finally {
      h.cleanup();
    }
  });

  test("unassigned vault is vault_not_covered", async () => {
    const h = await makeHarness();
    try {
      const res = await handleAccountMcp(
        nostrReq(
          FRIEND_SECRET,
          rpc("tools/call", {
            name: "create-note",
            arguments: { vault: "personal", content: "nope" },
          }),
        ),
        mcpDeps(h),
      );
      const body = (await res.json()) as { result?: { isError?: boolean; structuredContent?: { error_type?: string } } };
      expect(body.result?.structuredContent?.error_type).toBe("vault_not_covered");
    } finally {
      h.cleanup();
    }
  });

  test("tools/list hides create-note and grant tools from a read-role caller", async () => {
    const h = await makeHarness();
    const readerSecret = hexToBytes("55".repeat(32));
    const readerPub = bytesToHex(schnorr.getPublicKey(readerSecret));
    try {
      const reader = await createUser(h.db, "reader2", "correct-horse-battery-staple", {
        allowMulti: true,
        passwordChanged: true,
        assignedVaults: ["beta"],
        role: "read",
      });
      bindPubkeyFromHttpAuth(h.db, {
        userId: reader.id,
        pubkey: readerPub,
        proofEvent: "{}",
        proofEventId: "e".repeat(64),
        label: "test",
        now: new Date(),
      });
      const listed = await handleAccountMcp(nostrReq(readerSecret, rpc("tools/list")), mcpDeps(h));
      const names = (
        (await listed.json()) as { result: { tools: Array<{ name: string }> } }
      ).result.tools.map((t) => t.name);
      expect(names).toContain("list-vaults");
      expect(names).toContain("query-records");
      expect(names).not.toContain("create-record");
      expect(names).not.toContain("create-note");
      expect(names).not.toContain("update-note");
      expect(names).not.toContain("grant-access");
      expect(names).not.toContain("create-vault");
      expect(names).not.toContain("manage-token");
    } finally {
      h.cleanup();
    }
  });
});

describe("account MCP — update-note", () => {
  test("owner forwards JSON-RPC update-note with a write-or-higher mint", async () => {
    const h = await makeHarness();
    try {
      const seen: Array<{ url: string; method: string; scope: string; args: unknown }> = [];
      const fetchImpl = (input: string | URL | Request, init?: RequestInit) =>
        routeVaultMcp(input, init, {
          onCall: ({ url, method, scope, rpc }) => {
            seen.push({ url, method, scope, args: rpc.params?.arguments });
            return { id: "n1", path: "Log/hello", content: "there" };
          },
        });
      const res = await handleAccountMcp(
        nostrReq(
          OWNER_SECRET,
          rpc("tools/call", {
            name: "update-note",
            arguments: { vault: "beta", id: "n1", content: "there" },
          }),
        ),
        mcpDeps(h, { fetchImpl }),
      );
      const out = parseTool(
        (await res.json()) as { result: { content: Array<{ text: string }> } },
      ) as { id: string; content: string };
      expect(out.id).toBe("n1");
      expect(out.content).toBe("there");
      expect(seen).toHaveLength(1);
      expect(seen[0]?.url).toContain("/vault/beta/mcp");
      expect(seen[0]?.method).toBe("POST");
      expect(seen[0]?.scope).toMatch(/^vault:beta:(write|admin)$/);
      expect(seen[0]?.args).toEqual({ id: "n1", content: "there" });
    } finally {
      h.cleanup();
    }
  });

  test("path id stays in MCP arguments, not a REST URL", async () => {
    const h = await makeHarness();
    try {
      const seen: Array<{ url: string; args: Record<string, unknown> | undefined }> = [];
      const fetchImpl = (input: string | URL | Request, init?: RequestInit) =>
        routeVaultMcp(input, init, {
          onCall: ({ url, rpc }) => {
            seen.push({ url, args: rpc.params?.arguments });
            return { id: "n1", path: "Log/hello" };
          },
        });
      const res = await handleAccountMcp(
        nostrReq(
          OWNER_SECRET,
          rpc("tools/call", {
            name: "update-note",
            arguments: { vault: "beta", id: "Log/hello", append: " more", force: true },
          }),
        ),
        mcpDeps(h, { fetchImpl }),
      );
      expect(res.status).toBe(200);
      expect(seen).toHaveLength(1);
      expect(seen[0]?.url).toContain("/vault/beta/mcp");
      expect(seen[0]?.url).not.toContain("/api/notes");
      expect(seen[0]?.args).toEqual({ id: "Log/hello", append: " more", force: true });
    } finally {
      h.cleanup();
    }
  });

  test("read-role cannot update-note — Unknown tool, no tools/call", async () => {
    const h = await makeHarness();
    const readerSecret = hexToBytes("66".repeat(32));
    const readerPub = bytesToHex(schnorr.getPublicKey(readerSecret));
    const methods: string[] = [];
    try {
      const reader = await createUser(h.db, "reader3", "correct-horse-battery-staple", {
        allowMulti: true,
        passwordChanged: true,
        assignedVaults: ["beta"],
        role: "read",
      });
      bindPubkeyFromHttpAuth(h.db, {
        userId: reader.id,
        pubkey: readerPub,
        proofEvent: "{}",
        proofEventId: "f".repeat(64),
        label: "test",
        now: new Date(),
      });
      const res = await handleAccountMcp(
        nostrReq(
          readerSecret,
          rpc("tools/call", {
            name: "update-note",
            arguments: { vault: "beta", id: "n1", content: "nope" },
          }),
        ),
        mcpDeps(h, {
          fetchImpl: (input, init) =>
            routeVaultMcp(input, init, {
              onRequest: ({ rpc }) => methods.push(rpc.method ?? ""),
            }),
        }),
      );
      const body = (await res.json()) as {
        result?: { isError?: boolean; content?: Array<{ text?: string }> };
      };
      expect(body.result?.isError).toBe(true);
      expect(body.result?.content?.[0]?.text).toMatch(/Unknown tool: update-note/);
      expect((body.result as { structuredContent?: { error_type?: string } } | undefined)?.structuredContent?.error_type).toBe("unknown_tool");
      // T-700 K-8: the hub keeps no list of old names; the vault refuses it at the key's level there (read: the stub
      // vault, like a real one, would run it for a write hop).
      expect(methods).toEqual(["tools/list", "tools/call"]);
    } finally {
      h.cleanup();
    }
  });

  test("first-admin Bearer named beta:read cannot update-note on beta", async () => {
    const h = await makeHarness();
    const methods: string[] = [];
    try {
      const token = await bearer(h, ["account:self:vaults:beta:read"], h.ownerId);
      const res = await handleAccountMcp(
        bearerReq(
          token,
          rpc("tools/call", {
            name: "update-note",
            arguments: { vault: "beta", id: "n1", content: "nope" },
          }),
        ),
        mcpDeps(h, {
          fetchImpl: (input, init) =>
            routeVaultMcp(input, init, {
              onRequest: ({ rpc }) => methods.push(rpc.method ?? ""),
            }),
        }),
      );
      const body = (await res.json()) as {
        result?: { isError?: boolean; content?: Array<{ text?: string }> };
      };
      expect(body.result?.isError).toBe(true);
      expect(body.result?.content?.[0]?.text).toMatch(/Unknown tool: update-note/);
      expect((body.result as { structuredContent?: { error_type?: string } } | undefined)?.structuredContent?.error_type).toBe("unknown_tool");
      // T-700 K-8: the hub keeps no list of old names; the vault refuses it at the key's level there (read: the stub
      // vault, like a real one, would run it for a write hop).
      expect(methods).toEqual(["tools/list", "tools/call"]);
    } finally {
      h.cleanup();
    }
  });

  test("friend NIP-98 write-role can update-note on the assigned vault", async () => {
    const h = await makeHarness();
    try {
      const seen: Array<{ method: string; scope: string }> = [];
      const fetchImpl = (input: string | URL | Request, init?: RequestInit) =>
        routeVaultMcp(input, init, {
          onCall: ({ method, scope }) => {
            seen.push({ method, scope });
            return { id: "n-friend", content: "edited" };
          },
        });
      const res = await handleAccountMcp(
        nostrReq(
          FRIEND_SECRET,
          rpc("tools/call", {
            name: "update-note",
            arguments: { vault: "beta", id: "n-friend", append: " more" },
          }),
        ),
        mcpDeps(h, { fetchImpl }),
      );
      const out = parseTool(
        (await res.json()) as { result: { content: Array<{ text: string }> } },
      ) as { id: string };
      expect(out.id).toBe("n-friend");
      expect(seen).toEqual([{ method: "POST", scope: "vault:beta:admin" }]);
    } finally {
      h.cleanup();
    }
  });

  test("unassigned vault is vault_not_covered", async () => {
    const h = await makeHarness();
    try {
      const res = await handleAccountMcp(
        nostrReq(
          FRIEND_SECRET,
          rpc("tools/call", {
            name: "update-note",
            arguments: { vault: "personal", id: "n1", content: "nope" },
          }),
        ),
        mcpDeps(h),
      );
      const body = (await res.json()) as { result?: { isError?: boolean; structuredContent?: { error_type?: string } } };
      expect(body.result?.structuredContent?.error_type).toBe("vault_not_covered");
    } finally {
      h.cleanup();
    }
  });
});
describe("account MCP — vault module proxy", () => {
  test("schema-source is one tools/list POST to the highest-verb vault", async () => {
    const h = await makeHarness();
    try {
      const token = await bearer(h, [HOST_ADMIN_SCOPE]);
      const lists: string[] = [];
      const fetchImpl = (input: string | URL | Request, init?: RequestInit) =>
        routeVaultMcp(input, init, {
          onRequest: ({ vault, rpc }) => {
            if (rpc.method === "tools/list") lists.push(vault);
          },
        });
      await handleAccountMcp(bearerReq(token, rpc("tools/list")), mcpDeps(h, { fetchImpl }));
      expect(lists).toEqual(["beta"]);
    } finally {
      h.cleanup();
    }
  });

  test("schema-source falls back to the next covered vault when the highest-verb one is down", async () => {
    const h = await makeHarness();
    try {
      const token = await bearer(h, [HOST_ADMIN_SCOPE]);
      const lists: string[] = [];
      const fetchImpl = (input: string | URL | Request, init?: RequestInit) =>
        routeVaultMcp(input, init, {
          onList: ({ vault }) => {
            lists.push(vault);
            if (vault === "beta") throw new Error("beta down");
            return { tools: toolsForMintedScope("vault:personal:admin") };
          },
        });
      const listed = await handleAccountMcp(
        bearerReq(token, rpc("tools/list")),
        mcpDeps(h, { fetchImpl }),
      );
      const names = (
        (await listed.json()) as { result: { tools: Array<{ name: string }> } }
      ).result.tools.map((t) => t.name);
      expect(lists).toEqual(["beta", "personal"]);
      expect(names).toContain("query-records");
      expect(names).toContain("manage-keys");
      expect(names).toContain("list-vaults");
    } finally {
      h.cleanup();
    }
  });

  test("schema-source fallback: a lower vault's hints are dropped, an equal one's kept (T-456)", async () => {
    // The vault's list carries MCP annotations. A key that is admin on beta and read on personal must not
    // take personal's read-only hints when beta is down (e.g. `attachment-url` still uploads on beta).
    const hints = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
    const listWith = (fail: string) => (input: string | URL | Request, init?: RequestInit) =>
      routeVaultMcp(input, init, {
        onList: ({ vault }) => {
          if (vault === fail) throw new Error(`${fail} down`);
          return { tools: toolsForMintedScope(`vault:${vault}:read`).map((t) => ({ ...t, annotations: hints })) };
        },
      });
    const vaultInfo = async (token: string, fail: string) => {
      const listed = await handleAccountMcp(bearerReq(token, rpc("tools/list")), mcpDeps(h, { fetchImpl: listWith(fail) }));
      const tools = ((await listed.json()) as { result: { tools: Array<{ name: string; annotations?: unknown }> } }).result.tools;
      return { vaultInfo: tools.find((t) => t.name === "vault-info"), listVaults: tools.find((t) => t.name === "list-vaults") };
    };
    const h = await makeHarness();
    try {
      const mixed = await bearer(h, ["account:self:vaults:beta:admin", "account:self:vaults:personal:read"], h.ownerId);
      const lower = await vaultInfo(mixed, "beta");
      expect(lower.vaultInfo).toBeDefined();
      expect(lower.vaultInfo!.annotations).toEqual({ title: "Vault info" }); // no hints; its title stays (T-573)
      expect(lower.listVaults!.annotations).toBeDefined(); // the hub's own tools keep theirs
      const even = await bearer(h, [HOST_ADMIN_SCOPE]);
      expect((await vaultInfo(even, "beta")).vaultInfo!.annotations).toEqual({ ...hints, title: "Vault info" }); // a vault without titles gets one from the name (T-573)
    } finally {
      h.cleanup();
    }
  });

  test("tools/list emits human-readable title and annotations.title for every hub-native and proxied vault tool (T-573)", async () => {
    const h = await makeHarness();
    try {
      const token = await bearer(h, [HOST_ADMIN_SCOPE]);
      const fetchImpl = (input: string | URL | Request, init?: RequestInit) =>
        routeVaultMcp(input, init, {
          onList: ({ vault }) => ({
            tools: toolsForMintedScope(`vault:${vault}:admin`).map((t) => ({
              ...t,
              title: `Title for ${t.name}`,
              annotations: {
                title: `Title for ${t.name}`,
                readOnlyHint: t.name === "query-notes" || t.name === "vault-info",
                destructiveHint: false,
                idempotentHint: true,
                openWorldHint: false,
              },
            })),
          }),
        });
      const listed = await handleAccountMcp(bearerReq(token, rpc("tools/list")), mcpDeps(h, { fetchImpl }));
      expect(listed.status).toBe(200);
      const tools = (
        (await listed.json()) as {
          result: { tools: Array<{ name: string; title?: unknown; annotations?: Record<string, unknown> }> };
        }
      ).result.tools;
      const byName = new Map(tools.map((t) => [t.name, t]));
      expect(byName.get("list-vaults")?.title).toBe("List vaults");
      expect(byName.get("list-vaults")?.annotations?.title).toBe("List vaults");
      expect(byName.get("create-vault")?.title).toBe("Create vault");
      expect(byName.get("grant-access")?.title).toBe("Grant vault access");
      expect(byName.get("revoke-access")?.title).toBe("Revoke vault access");
      expect(byName.get("list-access")?.title).toBe("List vault access");
      expect(byName.get("invite-to-vault")?.title).toBe("Invite to vault");
      expect(byName.get("take-back-invite")?.title).toBe("Cancel vault invite");
      expect(byName.get("query-records")?.title).toBe("Title for query-records");
      expect(byName.get("query-records")?.annotations?.title).toBe("Title for query-records");
      for (const t of tools) {
        expect(typeof t.title, t.name).toBe("string");
        expect(String(t.title).trim().length, t.name).toBeGreaterThan(0);
        expect(t.annotations?.title, t.name).toBe(t.title);
      }
    } finally {
      h.cleanup();
    }
  });

  test("a vault from before titles: its tools still go out titled, from the name (T-573)", async () => {
    const h = await makeHarness();
    try {
      const token = await bearer(h, [HOST_ADMIN_SCOPE]);
      const fetchImpl = (input: string | URL | Request, init?: RequestInit) =>
        routeVaultMcp(input, init, { onList: ({ vault }) => ({ tools: toolsForMintedScope(`vault:${vault}:admin`) }) });
      const listed = await handleAccountMcp(bearerReq(token, rpc("tools/list")), mcpDeps(h, { fetchImpl }));
      const tools = ((await listed.json()) as { result: { tools: Array<{ name: string; title?: unknown; annotations?: Record<string, unknown> }> } }).result.tools;
      expect(tools.find((t) => t.name === "query-records")?.title).toBe("Query records");
      for (const t of tools) {
        expect({ tool: t.name, titled: typeof t.title === "string" && t.title !== "" }).toEqual({ tool: t.name, titled: true });
        expect({ tool: t.name, same: t.annotations?.title }).toEqual({ tool: t.name, same: t.title });
      }
    } finally {
      h.cleanup();
    }
  });

  test("schema-source all down degrades to hub-native only", async () => {
    const h = await makeHarness();
    try {
      const token = await bearer(h, [HOST_ADMIN_SCOPE]);
      const fetchImpl = async () => {
        throw new Error("all vaults down");
      };
      const listed = await handleAccountMcp(
        bearerReq(token, rpc("tools/list")),
        mcpDeps(h, { fetchImpl }),
      );
      expect(listed.status).toBe(200);
      const names = (
        (await listed.json()) as { result: { tools: Array<{ name: string }> } }
      ).result.tools.map((t) => t.name);
      expect(names).toEqual([
        "list-vaults",
        "create-vault",
        "grant-access",
        "revoke-access",
        "list-access",
        "invite-to-vault",
        "take-back-invite",
      ]);
    } finally {
      h.cleanup();
    }
  });

  test("no vaults installed: hub-native only, no fetch", async () => {
    const h = await makeHarness([]);
    let fetched = 0;
    try {
      const token = await bearer(h, [HOST_ADMIN_SCOPE]);
      const listed = await handleAccountMcp(
        bearerReq(token, rpc("tools/list")),
        mcpDeps(h, {
          fetchImpl: async () => {
            fetched += 1;
            return new Response("nope", { status: 500 });
          },
        }),
      );
      const names = (
        (await listed.json()) as { result: { tools: Array<{ name: string }> } }
      ).result.tools.map((t) => t.name);
      expect(names).toEqual(["list-vaults", "create-vault"]);
      expect(fetched).toBe(0);
      const queried = await handleAccountMcp(
        bearerReq(token, rpc("tools/call", { name: "query-notes", arguments: {} })),
        mcpDeps(h, {
          fetchImpl: async () => {
            fetched += 1;
            return new Response("nope", { status: 500 });
          },
        }),
      );
      const body = (await queried.json()) as {
        result?: { isError?: boolean; content?: Array<{ text?: string }> };
      };
      expect(body.result?.isError).toBe(true);
      expect(body.result?.content?.[0]?.text).toMatch(/Unknown tool: query-notes/);
      expect((body.result as { structuredContent?: { error_type?: string } } | undefined)?.structuredContent?.error_type).toBe("unknown_tool");
      expect(fetched).toBe(0);
    } finally {
      h.cleanup();
    }
  });

  test("list-types and manage-keys exist only because the live list included them", async () => {
    const h = await makeHarness();
    try {
      const token = await bearer(h, [HOST_ADMIN_SCOPE]);
      const listed = await handleAccountMcp(bearerReq(token, rpc("tools/list")), mcpDeps(h));
      const names = (
        (await listed.json()) as { result: { tools: Array<{ name: string }> } }
      ).result.tools.map((t) => t.name);
      expect(names).toContain("list-types");
      expect(names).toContain("manage-keys");
    } finally {
      h.cleanup();
    }
  });

  test("read-attachment image content is passed through, not stringified", async () => {
    const h = await makeHarness();
    try {
      const image = {
        content: [
          { type: "image", data: "abc", mimeType: "image/png" },
          { type: "text", text: '{"id":"att1"}' },
        ],
      };
      const fetchImpl = (input: string | URL | Request, init?: RequestInit) =>
        routeVaultMcp(input, init, {
          onCall: ({ rpc }) => {
            if (rpc.params?.name === "read-attachment") return image;
            return undefined;
          },
        });
      const res = await handleAccountMcp(
        nostrReq(
          OWNER_SECRET,
          rpc("tools/call", {
            name: "read-attachment",
            arguments: { vault: "beta", attachment_id: "att1" },
          }),
        ),
        mcpDeps(h, { fetchImpl }),
      );
      const body = (await res.json()) as {
        result: { content: Array<{ type: string; data?: string; mimeType?: string }> };
      };
      expect(body.result.content[0]).toEqual({
        type: "image",
        data: "abc",
        mimeType: "image/png",
      });
    } finally {
      h.cleanup();
    }
  });

  test("delete-note forwards to vault MCP", async () => {
    const h = await makeHarness();
    try {
      const seen: Array<{ name?: string; args?: Record<string, unknown> }> = [];
      const fetchImpl = (input: string | URL | Request, init?: RequestInit) =>
        routeVaultMcp(input, init, {
          onCall: ({ rpc }) => {
            seen.push({ name: rpc.params?.name, args: rpc.params?.arguments });
            return { deleted: true };
          },
        });
      const res = await handleAccountMcp(
        nostrReq(
          OWNER_SECRET,
          rpc("tools/call", { name: "delete-note", arguments: { vault: "beta", id: "n1" } }),
        ),
        mcpDeps(h, { fetchImpl }),
      );
      expect(res.status).toBe(200);
      expect(seen).toEqual([{ name: "delete-note", args: { id: "n1" } }]);
    } finally {
      h.cleanup();
    }
  });

  // Audit L6-02: the hub's own failure on the way to a vault was invisible in its log, like the vault's crashes.
  test("a vault the hub can't reach logs one mcp_tool_error line; a refusal logs none; arguments never", async () => {
    const h = await makeHarness();
    const marker = `marker-${Math.random().toString(36).slice(2)}`;
    const logged: string[] = [];
    const spy = spyOn(console, "error").mockImplementation((...a: unknown[]) => {
      logged.push(a.map(String).join(" "));
    });
    try {
      // The network is faked (outside our control): the vault's tools/list answers, the tools/call never connects.
      const fetchImpl = (input: string | URL | Request, init?: RequestInit) =>
        routeVaultMcp(input, init, {
          onCall: () => {
            throw new TypeError("Unable to connect. Is the computer able to access the url?");
          },
        });
      const res = await handleAccountMcp(
        nostrReq(
          OWNER_SECRET,
          rpc("tools/call", { name: "create-note", arguments: { vault: "beta", content: marker } }),
        ),
        mcpDeps(h, { fetchImpl }),
      );
      const body = (await res.json()) as { result?: { isError?: boolean } };
      expect(body.result?.isError).toBe(true);
      const crashes = logged.filter((l) => l.includes("event=mcp_tool_error"));
      expect(crashes).toHaveLength(1);
      expect(crashes[0]).toContain("tool=create-note");
      expect(crashes[0]).toContain("class=TypeError");
      expect(crashes[0]).toMatch(/ version=\S+$/);
      expect(logged.join("\n")).not.toContain(marker);

      logged.length = 0;
      const refused = await handleAccountMcp(
        nostrReq(
          FRIEND_SECRET,
          rpc("tools/call", {
            name: "create-note",
            arguments: { vault: "personal", content: marker },
          }),
        ),
        mcpDeps(h, { fetchImpl }),
      );
      const refusal = (await refused.json()) as { result?: { isError?: boolean; structuredContent?: { error_type?: string } } };
      expect(refusal.result?.structuredContent?.error_type).toBe("vault_not_covered");
      expect(logged.filter((l) => l.includes("event=mcp_tool_error"))).toEqual([]);
      expect(logged.join("\n")).not.toContain(marker);
    } finally {
      spy.mockRestore();
      h.cleanup();
    }
  });
});

describe("account MCP — NIP-98 bind", () => {
  test("payload mismatch is 401", async () => {
    const h = await makeHarness();
    try {
      const body = rpc("ping");
      const encoded = JSON.stringify(body);
      const event = signEvent(OWNER_SECRET, {
        tags: [
          ["u", MCP_URL],
          ["method", "POST"],
          ["payload", "0".repeat(64)],
        ],
      });
      const res = await handleAccountMcp(
        new Request(MCP_URL, {
          method: "POST",
          headers: {
            authorization: nostrHeader(event),
            accept: BOTH_ACCEPT,
            "content-type": "application/json",
          },
          body: encoded,
        }),
        mcpDeps(h),
      );
      expect(res.status).toBe(401);
    } finally {
      h.cleanup();
    }
  });
});

describe("account MCP — extra pins", () => {
  test("ping returns {}", async () => {
    const h = await makeHarness();
    try {
      const token = await bearer(h, [ACCOUNT_VAULTS_SCOPE]);
      const res = await handleAccountMcp(bearerReq(token, rpc("ping")), mcpDeps(h));
      expect(res.status).toBe(200);
      const body = (await res.json()) as { result: unknown };
      expect(body.result).toEqual({});
    } finally {
      h.cleanup();
    }
  });

  test("invalid JSON is 400 parse error", async () => {
    const h = await makeHarness();
    try {
      const token = await bearer(h, [ACCOUNT_VAULTS_SCOPE]);
      const res = await handleAccountMcp(
        new Request(MCP_URL, {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            accept: BOTH_ACCEPT,
            "content-type": "application/json",
          },
          body: "{not json",
        }),
        mcpDeps(h),
      );
      expect(res.status).toBe(400);
    } finally {
      h.cleanup();
    }
  });

  test("Bearer host:admin with aud=hub (operator SPA mint) still opens", async () => {
    const h = await makeHarness();
    try {
      const minted = await signAccessToken(h.db, {
        sub: h.ownerId,
        scopes: [HOST_ADMIN_SCOPE],
        audience: "hub",
        clientId: "parachute-hub-spa",
        issuer: ISSUER,
        ttlSeconds: 600,
      });
      const res = await handleAccountMcp(bearerReq(minted.token, rpc("initialize")), mcpDeps(h));
      expect(res.status).toBe(200);
    } finally {
      h.cleanup();
    }
  });

  test("Bearer leftover un-narrowed account:vaults still opens as a blanket grant", async () => {
    const h = await makeHarness();
    try {
      const token = await bearer(h, [ACCOUNT_VAULTS_UNNARROWED]);
      const res = await handleAccountMcp(
        bearerReq(token, rpc("tools/call", { name: "list-vaults", arguments: {} })),
        mcpDeps(h),
      );
      expect(res.status).toBe(200);
      const payload = parseTool(
        (await res.json()) as { result: { content: Array<{ text: string }> } },
      ) as { covered: string };
      expect(payload.covered).toBe("all");
    } finally {
      h.cleanup();
    }
  });

  test("Bearer account:self:write cannot open the door", async () => {
    const h = await makeHarness();
    try {
      const token = await bearer(h, [ACCOUNT_WRITE_SCOPE]);
      const res = await handleAccountMcp(bearerReq(token, rpc("initialize")), mcpDeps(h));
      expect(res.status).toBe(403);
    } finally {
      h.cleanup();
    }
  });

  test("Bearer narrowed account:self:vaults:beta lists only beta", async () => {
    const h = await makeHarness();
    try {
      const token = await bearer(h, ["account:self:vaults:beta"]);
      const res = await handleAccountMcp(
        bearerReq(token, rpc("tools/call", { name: "list-vaults", arguments: {} })),
        mcpDeps(h),
      );
      const payload = parseTool(
        (await res.json()) as { result: { content: Array<{ text: string }> } },
      ) as { covered: string; vaults: Array<{ name: string }> };
      expect(payload.covered).toBe("listed");
      expect(payload.vaults.map((v) => v.name)).toEqual(["beta"]);
    } finally {
      h.cleanup();
    }
  });

  test("NIP-98 read-role still lists and queries the assigned vault", async () => {
    const h = await makeHarness();
    const readerSecret = hexToBytes("44".repeat(32));
    const readerPub = bytesToHex(schnorr.getPublicKey(readerSecret));
    try {
      const reader = await createUser(h.db, "reader", "correct-horse-battery-staple", {
        allowMulti: true,
        passwordChanged: true,
        assignedVaults: ["beta"],
        role: "read",
      });
      bindPubkeyFromHttpAuth(h.db, {
        userId: reader.id,
        pubkey: readerPub,
        proofEvent: "{}",
        proofEventId: "c".repeat(64),
        label: "test",
        now: new Date(),
      });
      const listed = await handleAccountMcp(
        nostrReq(readerSecret, rpc("tools/call", { name: "list-vaults", arguments: {} })),
        mcpDeps(h),
      );
      const payload = parseTool(
        (await listed.json()) as { result: { content: Array<{ text: string }> } },
      ) as { vaults: Array<{ name: string }> };
      expect(payload.vaults.map((v) => v.name)).toEqual(["beta"]);
      const fetchImpl = (input: string | URL | Request, init?: RequestInit) =>
        routeVaultMcp(input, init, { onCall: () => [{ id: "n-beta" }] });
      const queried = await handleAccountMcp(
        nostrReq(
          readerSecret,
          rpc("tools/call", { name: "query-notes", arguments: { vault: "beta" } }),
        ),
        mcpDeps(h, { fetchImpl }),
      );
      expect(queried.status).toBe(200);
    } finally {
      h.cleanup();
    }
  });
});

describe("account MCP — hubFetch wiring", () => {
  test("unauthed POST is 401 JSON with PRM challenge, not HTML", async () => {
    const h = await makeHarness();
    try {
      const { hubFetch } = await import("../hub-server.ts");
      const handler = hubFetch(h.dir, {
        getDb: () => h.db,
        manifestPath: h.manifestPath,
        issuer: ISSUER,
      });
      const res = await handler(
        new Request(MCP_URL, {
          method: "POST",
          headers: { accept: BOTH_ACCEPT, "content-type": "application/json" },
          body: JSON.stringify(rpc("initialize")),
        }),
      );
      expect(res.status).toBe(401);
      expect(res.headers.get("content-type") ?? "").toContain("json");
      expect(res.headers.get("www-authenticate") ?? "").toContain(
        "/.well-known/oauth-protected-resource/account/mcp",
      );
      const text = await res.text();
      expect(text.toLowerCase()).not.toContain("<html");
    } finally {
      h.cleanup();
    }
  });

  test("GET PRM is public and advertises account:vaults", async () => {
    const h = await makeHarness();
    try {
      const { hubFetch } = await import("../hub-server.ts");
      const handler = hubFetch(h.dir, {
        getDb: () => h.db,
        manifestPath: h.manifestPath,
        issuer: ISSUER,
      });
      const res = await handler(
        new Request(`${ISSUER}/.well-known/oauth-protected-resource/account/mcp`),
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as { scopes_supported: string[]; resource: string };
      expect(body.resource).toBe(MCP_URL);
      expect(body.scopes_supported).toEqual([ACCOUNT_VAULTS_UNNARROWED]);
    } finally {
      h.cleanup();
    }
  });
});

describe("account MCP — grant-access", () => {
  test("NIP-98 owner grant-first: unknown pubkey becomes a key-only user and can list the vault", async () => {
    const h = await makeHarness();
    try {
      const granted = await handleAccountMcp(
        nostrReq(
          OWNER_SECRET,
          rpc("tools/call", {
            name: "grant-access",
            arguments: { pubkey: OTHER_PUBKEY, vault: "beta", role: "write" },
          }),
        ),
        mcpDeps(h),
      );
      const payload = parseTool(
        (await granted.json()) as { result: { content: Array<{ text: string }> } },
      ) as {
        pubkey: string;
        vault: string;
        role: string;
        created_user: boolean;
        unrestricted: boolean;
        user_id: string;
      };
      expect(payload.pubkey).toBe(OTHER_PUBKEY);
      expect(payload.vault).toBe("beta");
      expect(payload.role).toBe("write");
      expect(payload.created_user).toBe(true);
      expect(payload.unrestricted).toBe(false);
      const link = findPubkeyLink(h.db, OTHER_PUBKEY);
      expect(link?.userId).toBe(payload.user_id);
      expect(vaultVerbsForUserVault(h.db, payload.user_id, "beta")).toEqual([
        "read",
        "write",
        "admin",
      ]);
      expect(vaultVerbsForUserVault(h.db, payload.user_id, "personal")).toBeNull();

      const listed = await handleAccountMcp(
        nostrReq(OTHER_SECRET, rpc("tools/call", { name: "list-vaults", arguments: {} })),
        mcpDeps(h),
      );
      const coverage = parseTool(
        (await listed.json()) as { result: { content: Array<{ text: string }> } },
      ) as { covered: string; vaults: Array<{ name: string }> };
      expect(coverage.covered).toBe("listed");
      expect(coverage.vaults.map((v) => v.name)).toEqual(["beta"]);
    } finally {
      h.cleanup();
    }
  });

  test("grant-access accepts an npub and stores the decoded hex", async () => {
    // Every human-facing nostr surface shows npubs; the hub stores hex. The
    // decode happens at this edge, so nothing downstream ever sees bech32.
    const h = await makeHarness();
    try {
      const granted = await handleAccountMcp(
        nostrReq(
          OWNER_SECRET,
          rpc("tools/call", {
            name: "grant-access",
            arguments: { pubkey: OTHER_NPUB, vault: "beta", role: "read" },
          }),
        ),
        mcpDeps(h),
      );
      const payload = parseTool(
        (await granted.json()) as { result: { content: Array<{ text: string }> } },
      ) as { pubkey: string; user_id: string };
      expect(payload.pubkey).toBe(OTHER_PUBKEY);
      expect(findPubkeyLink(h.db, OTHER_PUBKEY)?.userId).toBe(payload.user_id);
      expect(vaultVerbsForUserVault(h.db, payload.user_id, "beta")).toEqual(["read"]);

      // The same key signing NIP-98 resolves to the user the npub created.
      const listed = await handleAccountMcp(
        nostrReq(OTHER_SECRET, rpc("tools/call", { name: "list-vaults", arguments: {} })),
        mcpDeps(h),
      );
      const coverage = parseTool(
        (await listed.json()) as { result: { content: Array<{ text: string }> } },
      ) as { vaults: Array<{ name: string }> };
      expect(coverage.vaults.map((v) => v.name)).toEqual(["beta"]);
    } finally {
      h.cleanup();
    }
  });

  test("second grant upserts role and does not wipe other vaults", async () => {
    const h = await makeHarness();
    try {
      await handleAccountMcp(
        nostrReq(
          OWNER_SECRET,
          rpc("tools/call", {
            name: "grant-access",
            arguments: { pubkey: OTHER_PUBKEY, vault: "beta", role: "write" },
          }),
        ),
        mcpDeps(h),
      );
      await handleAccountMcp(
        nostrReq(
          OWNER_SECRET,
          rpc("tools/call", {
            name: "grant-access",
            arguments: { pubkey: OTHER_PUBKEY, vault: "personal", role: "read" },
          }),
        ),
        mcpDeps(h),
      );
      const second = await handleAccountMcp(
        nostrReq(
          OWNER_SECRET,
          rpc("tools/call", {
            name: "grant-access",
            arguments: { pubkey: OTHER_PUBKEY, vault: "beta", role: "read" },
          }),
        ),
        mcpDeps(h),
      );
      const payload = parseTool(
        (await second.json()) as { result: { content: Array<{ text: string }> } },
      ) as { created_user: boolean; user_id: string };
      expect(payload.created_user).toBe(false);
      expect(vaultVerbsForUserVault(h.db, payload.user_id, "beta")).toEqual(["read"]);
      expect(getUserById(h.db, payload.user_id)?.assignedVaults.sort()).toEqual([
        "beta",
        "personal",
      ]);
    } finally {
      h.cleanup();
    }
  });

  test("friend with write on beta can grant beta, not personal", async () => {
    const h = await makeHarness();
    try {
      const ok = await handleAccountMcp(
        nostrReq(
          FRIEND_SECRET,
          rpc("tools/call", {
            name: "grant-access",
            arguments: { pubkey: OTHER_PUBKEY, vault: "beta", role: "read" },
          }),
        ),
        mcpDeps(h),
      );
      const payload = parseTool(
        (await ok.json()) as { result: { content: Array<{ text: string }> } },
      ) as { vault: string; user_id: string };
      expect(payload.vault).toBe("beta");
      expect(vaultVerbsForUserVault(h.db, payload.user_id, "beta")).toEqual(["read"]);
      expect(vaultVerbsForUserVault(h.db, payload.user_id, "personal")).toBeNull();

      const denied = await handleAccountMcp(
        nostrReq(
          FRIEND_SECRET,
          rpc("tools/call", {
            name: "grant-access",
            arguments: { pubkey: OTHER_PUBKEY, vault: "personal", role: "read" },
          }),
        ),
        mcpDeps(h),
      );
      const body = (await denied.json()) as { result?: { isError?: boolean; structuredContent?: { error_type?: string } } };
      expect(body.result?.structuredContent?.error_type).toBe("grant_not_permitted");
    } finally {
      h.cleanup();
    }
  });

  test("read-role assignee cannot grant", async () => {
    const h = await makeHarness();
    const readerSecret = hexToBytes("44".repeat(32));
    const readerPub = bytesToHex(schnorr.getPublicKey(readerSecret));
    try {
      const reader = await createUser(h.db, "reader", "correct-horse-battery-staple", {
        allowMulti: true,
        passwordChanged: true,
        assignedVaults: ["beta"],
        role: "read",
      });
      bindPubkeyFromHttpAuth(h.db, {
        userId: reader.id,
        pubkey: readerPub,
        proofEvent: "{}",
        proofEventId: "c".repeat(64),
        label: "test",
        now: new Date(),
      });
      const res = await handleAccountMcp(
        nostrReq(
          readerSecret,
          rpc("tools/call", {
            name: "grant-access",
            arguments: { pubkey: OTHER_PUBKEY, vault: "beta", role: "read" },
          }),
        ),
        mcpDeps(h),
      );
      const body = (await res.json()) as {
        result?: { isError?: boolean; content?: Array<{ text?: string }> };
      };
      expect(body.result?.isError).toBe(true);
      expect(body.result?.content?.[0]?.text).toMatch(/Unknown tool: grant-access/);
      expect((body.result as { structuredContent?: { error_type?: string } } | undefined)?.structuredContent?.error_type).toBe("unknown_tool");
    } finally {
      h.cleanup();
    }
  });

  test("member role: read+write on the vault, but the grant tools are hidden AND refused", async () => {
    // The lockdown's point. `member` maps to ["read","write"] — no `admin` —
    // and `admin` is exactly what `callerCanAdminVault` reads. So a member
    // principal uses the vault fully and cannot hand it to anyone else.
    const h = await makeHarness();
    const memberSecret = hexToBytes("55".repeat(32));
    const memberPub = bytesToHex(schnorr.getPublicKey(memberSecret));
    try {
      const member = await createUser(h.db, "member", "correct-horse-battery-staple", {
        allowMulti: true,
        passwordChanged: true,
        assignedVaults: ["beta"],
        role: "member",
      });
      bindPubkeyFromHttpAuth(h.db, {
        userId: member.id,
        pubkey: memberPub,
        proofEvent: "{}",
        proofEventId: "d".repeat(64),
        label: "test",
        now: new Date(),
      });
      expect(vaultVerbsForUserVault(h.db, member.id, "beta")).toEqual(["read", "write"]);

      // Hidden from the catalog — invisible below the verb, not merely refused.
      const listed = await handleAccountMcp(nostrReq(memberSecret, rpc("tools/list")), mcpDeps(h));
      const names = (
        (await listed.json()) as { result: { tools: Array<{ name: string }> } }
      ).result.tools.map((t) => t.name);
      expect(names).toContain("list-vaults");
      expect(names).not.toContain("grant-access");
      expect(names).not.toContain("revoke-access");
      expect(names).not.toContain("list-access");

      // And refused if called anyway.
      const res = await handleAccountMcp(
        nostrReq(
          memberSecret,
          rpc("tools/call", {
            name: "grant-access",
            arguments: { pubkey: OTHER_PUBKEY, vault: "beta", role: "read" },
          }),
        ),
        mcpDeps(h),
      );
      const body = (await res.json()) as {
        result?: { isError?: boolean; content?: Array<{ text?: string }> };
      };
      expect(body.result?.isError).toBe(true);
      expect(body.result?.content?.[0]?.text).toMatch(/Unknown tool: grant-access/);
      expect((body.result as { structuredContent?: { error_type?: string } } | undefined)?.structuredContent?.error_type).toBe("unknown_tool");

      // Below the tool catalog, the domain function itself refuses with the
      // repo's existing error shape.
      expect(callerCanAdminVault(h.db, memberCaller(member.id, memberPub), "beta")).toBe(false);
      await expect(
        grantAccess(
          h.db,
          memberCaller(member.id, memberPub),
          { pubkey: OTHER_PUBKEY, vault: "beta", role: "read" },
          new Set(["beta", "personal"]),
        ),
      ).rejects.toMatchObject({ name: "GrantError", errorType: "grant_not_permitted" });

      // Contrast: the write-role assignee on the same vault still grants.
      const ok = await handleAccountMcp(
        nostrReq(
          FRIEND_SECRET,
          rpc("tools/call", {
            name: "grant-access",
            arguments: { pubkey: OTHER_PUBKEY, vault: "beta", role: "member" },
          }),
        ),
        mcpDeps(h),
      );
      const granted = parseTool(
        (await ok.json()) as { result: { content: Array<{ text: string }> } },
      ) as { role: string; user_id: string };
      expect(granted.role).toBe("member");
      expect(vaultVerbsForUserVault(h.db, granted.user_id, "beta")).toEqual(["read", "write"]);
    } finally {
      h.cleanup();
    }
  });

  test("an unknown role is still refused — member widens the enum, it does not open it", async () => {
    const h = await makeHarness();
    try {
      const res = await handleAccountMcp(
        nostrReq(
          OWNER_SECRET,
          rpc("tools/call", {
            name: "grant-access",
            arguments: { pubkey: OTHER_PUBKEY, vault: "beta", role: "admin" },
          }),
        ),
        mcpDeps(h),
      );
      const body = (await res.json()) as { result?: { isError?: boolean; structuredContent?: { error_type?: string } } };
      expect(body.result?.structuredContent?.error_type).toBe("invalid_role");
    } finally {
      h.cleanup();
    }
  });

  test("a NIP-98 grant records the SIGNING pubkey as the grantor, via=mcp", async () => {
    // Several agent keys routinely link to one hub user, so the hub user id
    // cannot name the actor — the signing key can (hub#937 carries it).
    const h = await makeHarness();
    try {
      const res = await handleAccountMcp(
        nostrReq(
          OWNER_SECRET,
          rpc("tools/call", {
            name: "grant-access",
            arguments: { pubkey: OTHER_PUBKEY, vault: "beta", role: "member" },
          }),
        ),
        mcpDeps(h),
      );
      const payload = parseTool(
        (await res.json()) as { result: { content: Array<{ text: string }> } },
      ) as { user_id: string };
      expect(readGrantAttribution(h.db, payload.user_id, "beta")).toEqual({
        granted_by_user_id: h.ownerId,
        granted_by_pubkey: OWNER_PUBKEY,
        granted_via: "mcp",
      });
    } finally {
      h.cleanup();
    }
  });

  test("a Bearer grant records the door and the hub user, and a NULL pubkey", async () => {
    // No key signed a Bearer request. Recording one would fabricate
    // attribution, so the column stays NULL and reads as "unknown".
    const h = await makeHarness();
    try {
      const token = await bearer(h, [HOST_ADMIN_SCOPE]);
      const res = await handleAccountMcp(
        bearerReq(
          token,
          rpc("tools/call", {
            name: "grant-access",
            arguments: { pubkey: OTHER_PUBKEY, vault: "personal", role: "write" },
          }),
        ),
        mcpDeps(h),
      );
      const payload = parseTool(
        (await res.json()) as { result: { content: Array<{ text: string }> } },
      ) as { user_id: string };
      expect(readGrantAttribution(h.db, payload.user_id, "personal")).toEqual({
        granted_by_user_id: h.ownerId,
        granted_by_pubkey: null,
        granted_via: "mcp",
      });
    } finally {
      h.cleanup();
    }
  });

  test("list-access rows carry granted_by_pubkey and granted_via", async () => {
    const h = await makeHarness();
    try {
      await handleAccountMcp(
        nostrReq(
          OWNER_SECRET,
          rpc("tools/call", {
            name: "grant-access",
            arguments: { pubkey: OTHER_PUBKEY, vault: "beta", role: "member" },
          }),
        ),
        mcpDeps(h),
      );
      const listed = await handleAccountMcp(
        nostrReq(OWNER_SECRET, rpc("tools/call", { name: "list-access", arguments: {} })),
        mcpDeps(h),
      );
      const rows = parseTool(
        (await listed.json()) as { result: { content: Array<{ text: string }> } },
      ) as {
        access: Array<{
          pubkey: string;
          vault: string;
          role: string;
          granted_by_pubkey: string | null;
          granted_via: string | null;
        }>;
      };
      const row = rows.access.find((a) => a.pubkey === OTHER_PUBKEY && a.vault === "beta");
      expect(row?.role).toBe("member");
      expect(row?.granted_by_pubkey).toBe(OWNER_PUBKEY);
      expect(row?.granted_via).toBe("mcp");
    } finally {
      h.cleanup();
    }
  });

  test("granting the owner pubkey is unrestricted and writes no user_vaults row", async () => {
    const h = await makeHarness();
    try {
      const res = await handleAccountMcp(
        nostrReq(
          OWNER_SECRET,
          rpc("tools/call", {
            name: "grant-access",
            arguments: { pubkey: OWNER_PUBKEY, vault: "beta", role: "write" },
          }),
        ),
        mcpDeps(h),
      );
      const payload = parseTool(
        (await res.json()) as { result: { content: Array<{ text: string }> } },
      ) as { unrestricted: boolean; user_id: string };
      expect(payload.unrestricted).toBe(true);
      expect(payload.user_id).toBe(h.ownerId);
      expect(getUserById(h.db, h.ownerId)?.assignedVaults).toEqual([]);
    } finally {
      h.cleanup();
    }
  });

  test("invalid pubkey / missing vault / unknown vault / npub", async () => {
    const h = await makeHarness();
    try {
      const npub = await handleAccountMcp(
        nostrReq(
          OWNER_SECRET,
          rpc("tools/call", {
            name: "grant-access",
            arguments: { pubkey: "npub1qqqqqqq", vault: "beta", role: "write" },
          }),
        ),
        mcpDeps(h),
      );
      expect(
        ((await npub.json()) as { result?: { isError?: boolean; structuredContent?: { error_type?: string } } }).result?.structuredContent
          ?.error_type,
      ).toBe("invalid_pubkey");

      const missing = await handleAccountMcp(
        nostrReq(
          OWNER_SECRET,
          rpc("tools/call", {
            name: "grant-access",
            arguments: { pubkey: OTHER_PUBKEY, role: "write" },
          }),
        ),
        mcpDeps(h),
      );
      expect(
        ((await missing.json()) as { result?: { isError?: boolean; structuredContent?: { error_type?: string } } }).result?.structuredContent
          ?.error_type,
      ).toBe("invalid_vault");

      const unknown = await handleAccountMcp(
        nostrReq(
          OWNER_SECRET,
          rpc("tools/call", {
            name: "grant-access",
            arguments: { pubkey: OTHER_PUBKEY, vault: "ghost", role: "write" },
          }),
        ),
        mcpDeps(h),
      );
      expect(
        ((await unknown.json()) as { result?: { isError?: boolean; structuredContent?: { error_type?: string } } }).result?.structuredContent
          ?.error_type,
      ).toBe("vault_not_installed");

      const badRole = await handleAccountMcp(
        nostrReq(
          OWNER_SECRET,
          rpc("tools/call", {
            name: "grant-access",
            arguments: { pubkey: OTHER_PUBKEY, vault: "beta", role: "admin" },
          }),
        ),
        mcpDeps(h),
      );
      expect(
        ((await badRole.json()) as { result?: { isError?: boolean; structuredContent?: { error_type?: string } } }).result?.structuredContent
          ?.error_type,
      ).toBe("invalid_role");
    } finally {
      h.cleanup();
    }
  });

  test("revoke drops the row, leaves the user, refuses the owner", async () => {
    const h = await makeHarness();
    try {
      const granted = await handleAccountMcp(
        nostrReq(
          OWNER_SECRET,
          rpc("tools/call", {
            name: "grant-access",
            arguments: { pubkey: OTHER_PUBKEY, vault: "beta", role: "write" },
          }),
        ),
        mcpDeps(h),
      );
      const g = parseTool(
        (await granted.json()) as { result: { content: Array<{ text: string }> } },
      ) as { user_id: string };

      const revoked = await handleAccountMcp(
        nostrReq(
          OWNER_SECRET,
          rpc("tools/call", {
            name: "revoke-access",
            arguments: { pubkey: OTHER_PUBKEY, vault: "beta" },
          }),
        ),
        mcpDeps(h),
      );
      const r = parseTool(
        (await revoked.json()) as { result: { content: Array<{ text: string }> } },
      ) as { revoked: boolean };
      expect(r.revoked).toBe(true);
      expect(getUserById(h.db, g.user_id)).not.toBeNull();
      expect(vaultVerbsForUserVault(h.db, g.user_id, "beta")).toBeNull();
      expect(findPubkeyLink(h.db, OTHER_PUBKEY)?.userId).toBe(g.user_id);

      const ownerRevoke = await handleAccountMcp(
        nostrReq(
          OWNER_SECRET,
          rpc("tools/call", {
            name: "revoke-access",
            arguments: { pubkey: OWNER_PUBKEY, vault: "beta" },
          }),
        ),
        mcpDeps(h),
      );
      expect(
        ((await ownerRevoke.json()) as { result?: { isError?: boolean; structuredContent?: { error_type?: string } } }).result?.structuredContent
          ?.error_type,
      ).toBe("target_is_hub_admin");
    } finally {
      h.cleanup();
    }
  });

  test("list-access is pubkey-shaped; friend sees only vaults they can admin", async () => {
    const h = await makeHarness();
    try {
      await handleAccountMcp(
        nostrReq(
          OWNER_SECRET,
          rpc("tools/call", {
            name: "grant-access",
            arguments: { pubkey: OTHER_PUBKEY, vault: "personal", role: "write" },
          }),
        ),
        mcpDeps(h),
      );
      await handleAccountMcp(
        nostrReq(
          OWNER_SECRET,
          rpc("tools/call", {
            name: "grant-access",
            arguments: { pubkey: OTHER_PUBKEY, vault: "beta", role: "read" },
          }),
        ),
        mcpDeps(h),
      );

      const ownerList = await handleAccountMcp(
        nostrReq(OWNER_SECRET, rpc("tools/call", { name: "list-access", arguments: {} })),
        mcpDeps(h),
      );
      const ownerRows = parseTool(
        (await ownerList.json()) as { result: { content: Array<{ text: string }> } },
      ) as { access: Array<{ pubkey: string; vault: string; role: string }> };
      expect(
        ownerRows.access
          .filter((a) => a.pubkey === OTHER_PUBKEY)
          .map((a) => a.vault)
          .sort(),
      ).toEqual(["beta", "personal"]);

      const friendList = await handleAccountMcp(
        nostrReq(FRIEND_SECRET, rpc("tools/call", { name: "list-access", arguments: {} })),
        mcpDeps(h),
      );
      const friendRows = parseTool(
        (await friendList.json()) as { result: { content: Array<{ text: string }> } },
      ) as { access: Array<{ pubkey: string; vault: string }> };
      expect(friendRows.access.every((a) => a.vault === "beta")).toBe(true);
      expect(friendRows.access.some((a) => a.pubkey === OTHER_PUBKEY)).toBe(true);
    } finally {
      h.cleanup();
    }
  });

  test("Bearer host:admin can grant", async () => {
    const h = await makeHarness();
    try {
      const token = await bearer(h, [HOST_ADMIN_SCOPE]);
      const res = await handleAccountMcp(
        bearerReq(
          token,
          rpc("tools/call", {
            name: "grant-access",
            arguments: { pubkey: OTHER_PUBKEY, vault: "personal", role: "write" },
          }),
        ),
        mcpDeps(h),
      );
      const payload = parseTool(
        (await res.json()) as { result: { content: Array<{ text: string }> } },
      ) as { created_user: boolean; vault: string; user_id: string };
      expect(payload.created_user).toBe(true);
      expect(payload.vault).toBe("personal");
      expect(vaultVerbsForUserVault(h.db, payload.user_id, "personal")).toEqual([
        "read",
        "write",
        "admin",
      ]);
    } finally {
      h.cleanup();
    }
  });

  test("first-admin Bearer named beta:read cannot grant personal or beta", async () => {
    const h = await makeHarness();
    try {
      const token = await bearer(h, ["account:self:vaults:beta:read"]);
      const personal = await handleAccountMcp(
        bearerReq(
          token,
          rpc("tools/call", {
            name: "grant-access",
            arguments: { pubkey: OTHER_PUBKEY, vault: "personal", role: "write" },
          }),
        ),
        mcpDeps(h),
      );
      expect(
        (
          (await personal.json()) as {
            result?: { isError?: boolean; content?: Array<{ text?: string }> };
          }
        ).result?.content?.[0]?.text,
      ).toMatch(/Unknown tool: grant-access/);
      const beta = await handleAccountMcp(
        bearerReq(
          token,
          rpc("tools/call", {
            name: "grant-access",
            arguments: { pubkey: OTHER_PUBKEY, vault: "beta", role: "write" },
          }),
        ),
        mcpDeps(h),
      );
      expect(
        (
          (await beta.json()) as {
            result?: { isError?: boolean; content?: Array<{ text?: string }> };
          }
        ).result?.content?.[0]?.text,
      ).toMatch(/Unknown tool: grant-access/);
    } finally {
      h.cleanup();
    }
  });

  test("first-admin Bearer account:self:vaults (coverage wildcard) can grant personal", async () => {
    const h = await makeHarness();
    try {
      const token = await bearer(h, [ACCOUNT_VAULTS_SCOPE]);
      const res = await handleAccountMcp(
        bearerReq(
          token,
          rpc("tools/call", {
            name: "grant-access",
            arguments: { pubkey: OTHER_PUBKEY, vault: "personal", role: "write" },
          }),
        ),
        mcpDeps(h),
      );
      const payload = parseTool(
        (await res.json()) as { result: { content: Array<{ text: string }> } },
      ) as { vault: string; created_user: boolean };
      expect(payload.vault).toBe("personal");
      expect(payload.created_user).toBe(true);
    } finally {
      h.cleanup();
    }
  });

  test("friend Bearer named beta:read cannot grant even with write assignment", async () => {
    const h = await makeHarness();
    try {
      const token = await bearer(h, ["account:self:vaults:beta:read"], h.friendId);
      const res = await handleAccountMcp(
        bearerReq(
          token,
          rpc("tools/call", {
            name: "grant-access",
            arguments: { pubkey: OTHER_PUBKEY, vault: "beta", role: "write" },
          }),
        ),
        mcpDeps(h),
      );
      expect(
        (
          (await res.json()) as {
            result?: { isError?: boolean; content?: Array<{ text?: string }> };
          }
        ).result?.content?.[0]?.text,
      ).toMatch(/Unknown tool: grant-access/);
    } finally {
      h.cleanup();
    }
  });

  test("username collision on both n-prefixes refuses rather than granting the wrong user", async () => {
    const h = await makeHarness();
    try {
      await createUser(h.db, `n${OTHER_PUBKEY.slice(0, 31)}`, "correct-horse-battery-staple", {
        allowMulti: true,
        passwordChanged: true,
      });
      await createUser(h.db, `n${OTHER_PUBKEY.slice(1, 32)}`, "correct-horse-battery-staple", {
        allowMulti: true,
        passwordChanged: true,
      });
      const res = await handleAccountMcp(
        nostrReq(
          OWNER_SECRET,
          rpc("tools/call", {
            name: "grant-access",
            arguments: { pubkey: OTHER_PUBKEY, vault: "beta", role: "write" },
          }),
        ),
        mcpDeps(h),
      );
      expect(
        ((await res.json()) as { result?: { isError?: boolean; structuredContent?: { error_type?: string } } }).result?.structuredContent
          ?.error_type,
      ).toBe("username_taken");
      expect(findPubkeyLink(h.db, OTHER_PUBKEY)).toBeNull();
    } finally {
      h.cleanup();
    }
  });
});

describe("account MCP — hop JWT reuse (hub#918)", () => {
  function restoreHopEnv(prev: string | undefined): void {
    if (prev === undefined) delete process.env[ACCOUNT_MCP_HOP_TTL_ENV];
    else process.env[ACCOUNT_MCP_HOP_TTL_ENV] = prev;
    _resetAccountMcpHopCacheForTests();
  }

  function countingFetch(): { bearers: Set<string>; fetchImpl: typeof fetch } {
    const bearers = new Set<string>();
    const fetchImpl = (input: string | URL | Request, init?: RequestInit) => {
      const headers = input instanceof Request ? input.headers : new Headers(init?.headers);
      const auth = headers.get("authorization");
      if (auth) bearers.add(auth);
      return routeVaultMcp(input, init);
    };
    return { bearers, fetchImpl: fetchImpl as typeof fetch };
  }

  test("default: two list-tags calls mint a fresh hop JWT per vault RPC", async () => {
    const h = await makeHarness();
    const prev = process.env[ACCOUNT_MCP_HOP_TTL_ENV];
    delete process.env[ACCOUNT_MCP_HOP_TTL_ENV];
    _resetAccountMcpHopCacheForTests();
    const { bearers, fetchImpl } = countingFetch();
    try {
      const token = await bearer(h, [HOST_ADMIN_SCOPE]);
      for (let i = 0; i < 2; i++) {
        const res = await handleAccountMcp(
          bearerReq(token, rpc("tools/call", { name: "list-tags", arguments: { vault: "beta" } })),
          mcpDeps(h, { fetchImpl }),
        );
        expect(res.status).toBe(200);
      }
      // Each tools/call does tools/list (catalog) then tools/call — 4 RPCs,
      // 4 unregistered 60s mints. That is today's hop, and why manage-token
      // never sees a repeated principal.
      expect(bearers.size).toBe(4);
    } finally {
      restoreHopEnv(prev);
      h.cleanup();
    }
  });

  test("TTL=300: two list-tags calls share one hop JWT", async () => {
    const h = await makeHarness();
    const prev = process.env[ACCOUNT_MCP_HOP_TTL_ENV];
    process.env[ACCOUNT_MCP_HOP_TTL_ENV] = "300";
    _resetAccountMcpHopCacheForTests();
    const { bearers, fetchImpl } = countingFetch();
    try {
      const token = await bearer(h, [HOST_ADMIN_SCOPE]);
      for (let i = 0; i < 2; i++) {
        const res = await handleAccountMcp(
          bearerReq(token, rpc("tools/call", { name: "list-tags", arguments: { vault: "beta" } })),
          mcpDeps(h, { fetchImpl }),
        );
        expect(res.status).toBe(200);
      }
      expect(bearers.size).toBe(1);
    } finally {
      restoreHopEnv(prev);
      h.cleanup();
    }
  });

  // T-446: the hop carries the account credential's named key (the write stamp), so a cached hop belongs to the
  // credential that caused it: never handed to another key of the same person, and unreachable once its key is revoked.
  test("an account Bearer whose key claim is malformed is refused, not served unstamped", async () => {
    const h = await makeHarness();
    try {
      for (const key of [{ name: "fernhill", kind: "root" }, { name: "../x", kind: "app" }, { name: "fernhill", kind: "app", acts_for: "x" }, "fernhill"]) {
        const t = await signAccessToken(h.db, { sub: h.ownerId, scopes: ["account:self:vaults:beta:write"], audience: "account", clientId: "parachute-app-key", issuer: ISSUER, ttlSeconds: 600, extraClaims: { key } });
        const res = await handleAccountMcp(bearerReq(t.token, rpc("tools/list")), mcpDeps(h));
        expect(res.status, JSON.stringify(key)).toBe(401);
      }
    } finally {
      h.cleanup();
    }
  });

  test("TTL=300: a cached hop is never reused by another key, and a revoked key reaches no vault", async () => {
    const h = await makeHarness();
    const prev = process.env[ACCOUNT_MCP_HOP_TTL_ENV];
    process.env[ACCOUNT_MCP_HOP_TTL_ENV] = "300";
    _resetAccountMcpHopCacheForTests();
    const { bearers, fetchImpl } = countingFetch();
    const keyOf = (auth: string) =>
      (JSON.parse(Buffer.from(auth.replace(/^Bearer\s+/i, "").split(".")[1] ?? "", "base64url").toString()) as { key?: unknown }).key;
    try {
      const mintKey = async (name: string) =>
        (await signAccessToken(h.db, {
          sub: h.ownerId,
          scopes: ["account:self:vaults:beta:write"],
          audience: "account",
          clientId: "parachute-app-key",
          issuer: ISSUER,
          ttlSeconds: 600,
          extraClaims: { key: { name, kind: "app" } },
        }).then((m) => {
          recordTokenMint(h.db, { jti: m.jti, createdVia: "app_key", subject: h.ownerId, userId: h.ownerId, clientId: "parachute-app-key", scopes: ["account:self:vaults:beta:write"], expiresAt: m.expiresAt });
          return m;
        }));
      const a = await mintKey("fernhill-a");
      const b = await mintKey("fernhill-b");
      const call = (token: string) =>
        handleAccountMcp(
          bearerReq(token, rpc("tools/call", { name: "list-tags", arguments: { vault: "beta" } })),
          mcpDeps(h, { fetchImpl }),
        );
      expect((await call(a.token)).status).toBe(200);
      expect((await call(b.token)).status).toBe(200);
      // One hop per key, each naming its own key.
      expect(bearers.size).toBe(2);
      expect([...bearers].map(keyOf).map((k) => (k as { name: string }).name).sort()).toEqual(["fernhill-a", "fernhill-b"]);
      // Revoke a: its next call is refused at the door and reaches no vault, cached hop or not.
      expect(revokeTokenByJti(h.db, a.jti, new Date())).toBe(true);
      const before = bearers.size;
      expect((await call(a.token)).status).toBe(401);
      expect(bearers.size).toBe(before);
    } finally {
      restoreHopEnv(prev);
      h.cleanup();
    }
  });
});

// ── 0.9.1 "one multi-vault door": the hop token is minted at the KEY's level on that vault (T-446) ─────────────
// The vault behind the hop is a fake router here, but the hop token it reads is the real one the hub signed: these
// read its claims (scope, aud, vault_scope), not a mock's call log.
describe("account MCP — hop token at the key's level (T-446)", () => {
  interface Hop {
    vault: string;
    method: string;
    tool: string | undefined;
    scope: string;
    aud: unknown;
    vaultScope: unknown;
  }
  function claims(auth: string | null): Record<string, unknown> {
    const part = (auth ?? "").replace(/^Bearer\s+/i, "").split(".")[1] ?? "";
    try {
      return JSON.parse(Buffer.from(part, "base64url").toString()) as Record<string, unknown>;
    } catch {
      return {};
    }
  }
  async function call(
    h: Harness,
    scopes: string[],
    sub: string,
    name: string,
    args: Record<string, unknown>,
  ) {
    const hops: Hop[] = [];
    const fetchImpl = (input: string | URL | Request, init?: RequestInit) => {
      const headers = input instanceof Request ? input.headers : new Headers(init?.headers);
      const c = claims(headers.get("authorization"));
      return routeVaultMcp(input, init, {
        // As the vault does: a write tool under a hop token without the write verb is not a tool it knows.
        onCall: ({ scope, rpc }) =>
          rpc.params?.name === "create-note" && !/:(write|admin)\b/.test(scope)
            ? {
                content: [{ type: "text", text: '{"error_type":"unknown_tool","message":"Unknown tool: create-note","tool":"create-note"}' }],
                structuredContent: { error_type: "unknown_tool", message: "Unknown tool: create-note", tool: "create-note" },
                isError: true,
              }
            : undefined,
        onRequest: ({ vault, rpc }) =>
          hops.push({
            vault,
            method: rpc.method ?? "",
            tool: rpc.params?.name,
            scope: String(c.scope ?? ""),
            aud: c.aud,
            vaultScope: c.vault_scope,
          }),
      });
    };
    const token = await bearer(h, scopes, sub);
    const res = await handleAccountMcp(
      bearerReq(token, rpc("tools/call", { name, arguments: args })),
      mcpDeps(h, { fetchImpl }),
    );
    const body = (await res.json()) as {
      result?: { isError?: boolean; content?: Array<{ text?: string }> };
    };
    return {
      hops,
      isError: body.result?.isError === true,
      text: body.result?.content?.[0]?.text ?? "",
    };
  }

  const writes = (hops: Hop[]) =>
    hops.filter((x) => x.method === "tools/call" && x.tool === "create-note");

  test("read on personal, write on beta: no write reaches personal, and each hop carries that vault's level", async () => {
    const h = await makeHarness();
    try {
      const scopes = ["account:self:vaults:personal:read", "account:self:vaults:beta:write"];
      const a = await call(h, scopes, h.ownerId, "create-note", {
        vault: "personal",
        content: "no",
      });
      expect(a.isError).toBe(true);
      expect(a.hops.filter((x) => x.vault === "personal").length).toBeGreaterThan(0);
      for (const hop of a.hops.filter((x) => x.vault === "personal"))
        expect(hop.scope).toBe("vault:personal:read");
      const b = await call(h, scopes, h.ownerId, "create-note", { vault: "beta", content: "yes" });
      expect(b.isError).toBe(false);
      const hop = writes(b.hops)[0]!;
      expect(hop.scope).toBe("vault:beta:write");
      expect(hop.aud).toBe("vault.beta");
      expect(hop.vaultScope).toEqual(["beta"]);
    } finally {
      h.cleanup();
    }
  });

  test("a key that is read on every vault (`*:read`) never mints above read, even for the owner", async () => {
    const h = await makeHarness();
    try {
      const r = await call(h, ["account:self:vaults:*:read"], h.ownerId, "create-note", {
        vault: "beta",
        content: "no",
      });
      expect(r.isError).toBe(true);
      expect(r.hops.length).toBeGreaterThan(0);
      for (const hop of r.hops) expect(hop.scope).toBe(`vault:${hop.vault}:read`);
    } finally {
      h.cleanup();
    }
  });

  test("a key that is write on every vault (`*:write`) mints write, not the owner's admin", async () => {
    const h = await makeHarness();
    try {
      const r = await call(h, ["account:self:vaults:*:write"], h.ownerId, "create-note", {
        vault: "beta",
        content: "yes",
      });
      expect(r.isError).toBe(false);
      for (const hop of r.hops) expect(hop.scope).toBe(`vault:${hop.vault}:write`);
    } finally {
      h.cleanup();
    }
  });

  test("the key's level is capped by the person's role: a read-role friend's `*:write` key stays read", async () => {
    const h = await makeHarness();
    try {
      h.db
        .prepare("UPDATE user_vaults SET role = 'read' WHERE user_id = ? AND vault_name = 'beta'")
        .run(h.friendId);
      const r = await call(h, ["account:self:vaults:*:write"], h.friendId, "create-note", {
        vault: "beta",
        content: "no",
      });
      expect(r.isError).toBe(true);
      for (const hop of r.hops) expect(hop.scope).toBe("vault:beta:read");
    } finally {
      h.cleanup();
    }
  });
});

// T-700 K-8: one tool list for every door. The vault leaves the old names out of tools/list and still runs them; the
// hub keeps no list of its own, so a call naming one reaches the vault, at the key's level there.
describe("account MCP — the old names (T-700 K-8)", () => {
  test("an old name the list leaves out still reaches the vault and runs there", async () => {
    const h = await makeHarness();
    const calls: Array<{ name?: string; scope: string }> = [];
    try {
      const token = await bearer(h, ["account:self:vaults:personal:admin"]);
      const fetchImpl = (input: string | URL | Request, init?: RequestInit) =>
        routeVaultMcp(input, init, { onRequest: (c) => c.rpc.method === "tools/call" && calls.push({ name: c.rpc.params?.name, scope: c.scope }) });
      const listed = await handleAccountMcp(bearerReq(token, rpc("tools/list")), mcpDeps(h, { fetchImpl }));
      const names = ((await listed.json()) as { result: { tools: Array<{ name: string }> } }).result.tools.map((t) => t.name);
      expect(names).not.toContain("prune-schema");
      const res = await handleAccountMcp(
        bearerReq(token, rpc("tools/call", { name: "prune-schema", arguments: { vault: "personal" } })),
        mcpDeps(h, { fetchImpl }),
      );
      const body = (await res.json()) as { result?: { isError?: boolean } };
      expect(body.result?.isError).toBeFalsy();
      expect(calls).toEqual([{ name: "prune-schema", scope: "vault:personal:admin" }]);
    } finally {
      h.cleanup();
    }
  });

  test("a name naming no vault is the hub's unknown tool, with no hop", async () => {
    const h = await makeHarness();
    const methods: string[] = [];
    try {
      const token = await bearer(h, ["account:self:vaults:personal:admin"]);
      const fetchImpl = (input: string | URL | Request, init?: RequestInit) =>
        routeVaultMcp(input, init, { onRequest: ({ rpc }) => methods.push(rpc.method ?? "") });
      const res = await handleAccountMcp(bearerReq(token, rpc("tools/call", { name: "prune-schema", arguments: {} })), mcpDeps(h, { fetchImpl }));
      const body = (await res.json()) as { result?: { structuredContent?: { error_type?: string; message?: string } } };
      expect(body.result?.structuredContent?.error_type).toBe("unknown_tool");
      expect(methods).not.toContain("tools/call");
    } finally {
      h.cleanup();
    }
  });

  // The account door keeps no tag scope: its hop to a vault carries none. A key narrowed to tags, a skills pin or a
  // grant would come out wider than it went in, so it is refused at the door.
  for (const permissions of [{ scoped_tags: ["work"] }, { skills_pin: "none" }, { grant: "g1" }, { grant: null }, { skills_pin: null }]) {
    test(`a key carrying ${JSON.stringify(permissions)} can't use the account door`, async () => {
      const h = await makeHarness();
      let fetched = 0;
      try {
        const minted = await signAccessToken(h.db, {
          sub: h.ownerId,
          scopes: ["account:self:vaults:personal:admin"],
          audience: "account",
          clientId: "parachute-hub-spa",
          issuer: ISSUER,
          ttlSeconds: 600,
          extraClaims: { permissions },
        });
        for (const [name, args] of [["list-vaults", {}], ["create-vault", { name: "x" }], ["list-access", { vault: "personal" }], ["grant-access", { vault: "personal" }], ["manage-types", { vault: "personal", action: "prune" }], ["prune-schema", { vault: "personal" }]] as const) {
          const res = await handleAccountMcp(
            bearerReq(minted.token, rpc("tools/call", { name, arguments: args })),
            mcpDeps(h, { fetchImpl: async (input, init) => { fetched += 1; return routeVaultMcp(input, init); } }),
          );
          expect({ name, status: res.status }).toEqual({ name, status: 403 });
        }
        expect(fetched).toBe(0);
      } finally {
        h.cleanup();
      }
    });
  }

  test("a key whose scoped_tags is null (unscoped, as on the vault) is not refused", async () => {
    const h = await makeHarness();
    try {
      const minted = await signAccessToken(h.db, {
        sub: h.ownerId,
        scopes: ["account:self:vaults:personal:admin"],
        audience: "account",
        clientId: "parachute-hub-spa",
        issuer: ISSUER,
        ttlSeconds: 600,
        extraClaims: { permissions: { scoped_tags: null } },
      });
      const res = await handleAccountMcp(bearerReq(minted.token, rpc("tools/call", { name: "list-vaults", arguments: {} })), mcpDeps(h, { fetchImpl: (input, init) => routeVaultMcp(input, init) }));
      expect(res.status).toBe(200);
    } finally {
      h.cleanup();
    }
  });
});
