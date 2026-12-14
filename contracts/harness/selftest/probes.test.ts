// Self-tests for suites/door/_probes.ts and suites/door/_door.ts `lacks()`:
//   - every live probe answers true/false from real HTTP/MCP responses against a local throwaway server;
//   - temporary probe keys are revoked immediately after probing;
//   - `lacks(id)` reads `!door().has[id]` synchronously and throws for any unprobed id.
import { afterAll, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { allowOrigins } from "../guard.ts";
import { lacks, type Door } from "../../suites/door/_door.ts";
import { PROBE_IDS, probeDoor } from "../../suites/door/_probes.ts";

interface FakeFeatures {
  addAttachment: boolean;
  /** `POST /api/applets/check` answers (T-721). */
  appletsCheck: boolean;
  accountDoorKey: boolean;
  accountDoorAccountCred: boolean;
  accountManageTypes: boolean;
  exportKey: boolean;
  shareAVault: boolean;
  shareByEmail: boolean;
  signInKeysOnAccountDoor: boolean;
  oauthConsent: boolean;
  /** The account credential's session lists the account tools (`create-vault`): an admin session on the account door. */
  accountAdminTools: boolean;
  /** The consent screen approves the level-less `account:vaults` grant (the whole account). */
  accountAdminOAuth: boolean;
  /** `POST /account/invites/join` mails the address a code (else `409 no_mail`, a door that sends no mail). */
  inviteMail: boolean;
  /** query-records' reference names `createdViaName` (T-709). */
  writerNames: boolean;
}

const ALL_ON: FakeFeatures = {
  addAttachment: true,
  appletsCheck: true,
  accountDoorKey: true,
  accountDoorAccountCred: true,
  accountManageTypes: true,
  exportKey: true,
  shareAVault: true,
  shareByEmail: true,
  signInKeysOnAccountDoor: true,
  oauthConsent: true,
  accountAdminTools: true,
  accountAdminOAuth: true,
  inviteMail: true,
  writerNames: true,
};
const ALL_OFF: FakeFeatures = Object.fromEntries(Object.keys(ALL_ON).map((k) => [k, false])) as unknown as FakeFeatures;

let features: FakeFeatures = { ...ALL_ON };
const mintedKeys = new Map<string, { kind: "mv" | "export"; token: string }>();
const revokedKeys = new Set<string>();
let lastExportQuery = "";
let failPath = "";
let forbidPath = "";
let accountMcpPaths: string[] = [];
let revokedGrants: string[] = [];
let revokeStatus = 200;
let joinReply: { status: number; body?: unknown } | null = null;

function jsonRpc(id: unknown, result: unknown) {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

let origin = "";
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req): Promise<Response> {
    const url = new URL(req.url);
    const p = url.pathname;
    const auth = req.headers.get("authorization") ?? "";
    if (p === failPath) return new Response("unavailable", { status: 503 });
    if (p === forbidPath) return Response.json({ error: "forbidden" }, { status: 403 });

    if (p === "/account/token" && req.method === "POST") {
      return Response.json({ token: "acct-bearer" });
    }
    if (p === "/account/vaults/v1/token" && req.method === "POST") {
      return Response.json({ vault_token: "vault-admin-bearer" });
    }
    if (p === "/account/keys" && req.method === "POST") {
      const body = (await req.json()) as { name: string; vaults?: Record<string, string>; can?: string };
      if (body.vaults) {
        if (!features.accountDoorKey) return Response.json({ error: "unsupported" }, { status: 400 });
        const tok = `mv-${body.name}`;
        mintedKeys.set(body.name, { kind: "mv", token: tok });
        return Response.json({ name: body.name, token: tok }, { status: 201 });
      }
      if (body.can === "export") {
        if (!features.exportKey) return Response.json({ error: "invalid_scope" }, { status: 400 });
        const tok = `exp-${body.name}`;
        mintedKeys.set(body.name, { kind: "export", token: tok });
        return Response.json({ name: body.name, token: tok, can: "export" }, { status: 201 });
      }
      return Response.json({ error: "bad_request" }, { status: 400 });
    }
    if (p.startsWith("/account/keys/") && req.method === "DELETE") {
      const name = decodeURIComponent(p.slice("/account/keys/".length));
      revokedKeys.add(name);
      return Response.json({ name, revoked_at: new Date().toISOString() });
    }
    if (p === "/vault/v1/api/applets/check" && req.method === "POST") {
      if (auth !== "Bearer vault-admin-bearer") return new Response("unauthorized", { status: 401 });
      if (!features.appletsCheck) return Response.json({ error: "Not found" }, { status: 404 });
      const b = (await req.json().catch(() => null)) as { body?: string } | null;
      if (typeof b?.body === "string" && b.body.length > 400_000) {
        return Response.json({ ok: false, errors: ["too large to check"], warnings: [], imports: [], bytes: b.body.length });
      }
      return Response.json({ ok: true, errors: [], warnings: [], imports: [], bytes: 1 });
    }
    if (p === "/vault/v1/api/export" && req.method === "GET") {
      lastExportQuery = url.search;
      const isExportTok = [...mintedKeys.values()].some((k) => k.kind === "export" && auth === `Bearer ${k.token}`);
      return isExportTok && features.exportKey ? new Response(new Uint8Array([0, 0]), { status: 200 }) : new Response("forbidden", { status: 403 });
    }
    if (p === "/vault/v1/mcp" && req.method === "POST") {
      if (auth !== "Bearer vault-admin-bearer") return new Response("unauthorized", { status: 401 });
      const rpc = (await req.json()) as { id?: unknown; method: string };
      if (rpc.method === "initialize") {
        return jsonRpc(rpc.id, { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "fake-vault", version: "0" } });
      }
      if (rpc.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (rpc.method === "tools/list") {
        const tools = [{ name: "query-records", inputSchema: { type: "object" } }];
        if (features.addAttachment) tools.push({ name: "add-attachment", inputSchema: { type: "object" } });
        return jsonRpc(rpc.id, { tools });
      }
      if (rpc.method === "tools/call") {
        const reference = { tool: "query-records", description: features.writerNames ? "… `createdViaName` …" : "… `createdVia` …" };
        return jsonRpc(rpc.id, { content: [{ type: "text", text: JSON.stringify(reference) }] });
      }
    }
    if ((p === "/account/mcp" || p === "/mcp") && req.method === "POST") {
      accountMcpPaths.push(p);
      const isAcct = auth === "Bearer acct-bearer";
      const isMv = [...mintedKeys.values()].some((k) => k.kind === "mv" && auth === `Bearer ${k.token}`);
      const isNostr = auth.startsWith("Nostr ");
      if (isAcct && !features.accountDoorAccountCred) return new Response("unauthorized", { status: 401 });
      if (!isAcct && !isMv && !isNostr) return new Response("unauthorized", { status: 401 });
      const rpc = (await req.json()) as { id?: unknown; method: string };
      if (rpc.method === "initialize") {
        return jsonRpc(rpc.id, { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "fake-account", version: "0" } });
      }
      if (rpc.method === "notifications/initialized") return new Response(null, { status: 202 });
      if (rpc.method === "tools/list") {
        const tools: { name: string; inputSchema: Record<string, unknown> }[] = [{ name: "list-vaults", inputSchema: { type: "object" } }];
        if (isMv && features.accountManageTypes) tools.push({ name: "manage-types", inputSchema: { type: "object" } });
        if (isNostr && features.shareAVault) tools.push({ name: "invite-to-vault", inputSchema: { type: "object" } });
        if (isAcct && features.accountAdminTools) tools.push({ name: "create-vault", inputSchema: { type: "object" } });
        return jsonRpc(rpc.id, { tools });
      }
    }
    if (p === "/account/vaults/v1/invites" && req.method === "POST") {
      return features.shareByEmail ? Response.json({ error: "email_required" }, { status: 400 }) : new Response("not found", { status: 404 });
    }
    if (p === "/account/invites/join" && req.method === "POST") {
      if (joinReply) return joinReply.body === undefined ? new Response("not found", { status: joinReply.status }) : Response.json(joinReply.body, { status: joinReply.status });
      if (!features.shareByEmail) return new Response("not found", { status: 404 });
      return features.inviteMail
        ? Response.json({ error: "no_invite" }, { status: 404 })
        : Response.json({ error: "no_mail" }, { status: 409 });
    }
    if (p === "/account/pubkeys" && req.method === "GET") {
      return features.signInKeysOnAccountDoor ? Response.json({ pubkeys: [] }) : new Response("not found", { status: 404 });
    }
    if (p === "/.well-known/oauth-authorization-server" && req.method === "GET") {
      return Response.json({
        issuer: origin,
        authorization_endpoint: `${origin}/oauth/authorize`,
        registration_endpoint: `${origin}/oauth/register`,
        token_endpoint: `${origin}/oauth/token`,
        revocation_endpoint: `${origin}/oauth/revoke`,
      });
    }
    if (p === "/oauth/register" && req.method === "POST") {
      return Response.json({ client_id: "probe-client" }, { status: 201 });
    }
    if (p === "/oauth/authorize" && req.method === "GET") {
      if (!features.oauthConsent) return Response.redirect(`${origin}/login`, 302);
      return new Response('<form><input type="hidden" name="__action" value="consent"></form>', {
        status: 200,
        headers: { "content-type": "text/html" },
      });
    }
    if (p === "/oauth/authorize" && req.method === "POST") {
      const form = new URLSearchParams(await req.text());
      // A cloud-style door's consent: the whole account (no per-vault levels) is refused with 400 unless allowed.
      if (form.get("scope") !== "account:vaults" || form.has("account_vault_levels")) return new Response("bad", { status: 400 });
      if (!features.accountAdminOAuth) return new Response("<title>Invalid request</title>", { status: 400, headers: { "content-type": "text/html" } });
      return Response.redirect(`${form.get("redirect_uri")}?code=probe-code&state=${form.get("state")}`, 302);
    }
    if (p === "/oauth/token" && req.method === "POST") {
      const form = new URLSearchParams(await req.text());
      if (form.get("code") !== "probe-code" || !form.get("code_verifier")) return Response.json({ error: "invalid_grant" }, { status: 400 });
      return Response.json({ access_token: "probe-access", refresh_token: "probe-refresh", token_type: "Bearer" });
    }
    if (p === "/oauth/revoke" && req.method === "POST") {
      revokedGrants.push(new URLSearchParams(await req.text()).get("token") ?? "");
      return new Response(null, { status: revokeStatus });
    }
    return new Response("not found", { status: 404 });
  },
});

origin = `http://127.0.0.1:${server.port}`;
allowOrigins(origin);

afterAll(() => {
  server.stop(true);
});

const baseDoor = (overrides: Partial<Door> = {}): Door => ({
  kind: "box",
  label: "box-0.9.1",
  release: "0.9.1",
  issuer: origin,
  vaultOrigin: origin,
  accountMcp: `${origin}/account/mcp`,
  app: "https://app.example",
  vault: "v1",
  otherVault: "v2",
  signIn: { how: "cookie", cookie: "session=abc", csrf: "tok" },
  ownerKey: "22".repeat(32),
  ...overrides,
});

describe("live door probes (_probes.ts)", () => {
  test("every probe answers true when its surface is served, and minted probe keys are revoked", async () => {
    features = { ...ALL_ON };
    mintedKeys.clear();
    revokedKeys.clear();
    lastExportQuery = "";

    const got = await probeDoor(baseDoor());
    expect(Object.keys(got).sort()).toEqual([...PROBE_IDS].sort());
    for (const id of PROBE_IDS) expect({ id, value: got[id] }).toEqual({ id, value: true });

    // Every temporary key minted during probing was cleaned up, and export-key used ?since= to avoid moving last_export_at.
    expect([...mintedKeys.keys()].sort()).toEqual([...revokedKeys].sort());
    expect(mintedKeys.size).toBe(2);
    expect(lastExportQuery).toContain("since=");
  });

  test("every probe answers false when its surface is absent", async () => {
    features = { ...ALL_OFF };
    const got = await probeDoor(baseDoor({ app: null, signIn: { how: "nostr", secretKey: "22".repeat(32) } }));
    for (const id of PROBE_IDS) expect({ id, value: got[id] }).toEqual({ id, value: false });
  });

  test("oauth-approval answers false when consent fails to render even with a cookie session", async () => {
    features = { ...ALL_ON, oauthConsent: false };
    const got = await probeDoor(baseDoor());
    expect(got["oauth-approval"]).toBe(false);
  });

  test("account-door-admin: a cloud-style door that refuses the whole-account grant has no admin session; one that approves it has", async () => {
    const cloud = baseDoor({ kind: "cloud", label: "cloud-0.9.1", accountMcp: `${origin}/mcp` });
    features = { ...ALL_ON, accountDoorAccountCred: false, accountAdminOAuth: false };
    expect((await probeDoor(cloud))["account-door-admin"]).toBe(false);
    // Approved: true, and the probe takes the grant back.
    features = { ...ALL_ON, accountDoorAccountCred: false, accountAdminOAuth: true };
    revokedGrants = [];
    expect((await probeDoor(cloud))["account-door-admin"]).toBe(true);
    expect(revokedGrants.sort()).toEqual(["probe-access", "probe-refresh"]);
    // A door with OAuth approval is asked the way accountSession asks it: its account credential doesn't count.
    features = { ...ALL_ON, accountAdminOAuth: false };
    expect((await probeDoor(cloud))["account-door-admin"]).toBe(false);
    // Without OAuth approval the account credential answers, as in accountSession.
    features = { ...ALL_ON, oauthConsent: false, accountAdminOAuth: false };
    expect((await probeDoor(cloud))["account-door-admin"]).toBe(true);
    // A box whose account credential opens the account door but lists no account tools: not an admin session (a box's
    // consent form is not posted; its golden fingerprint holds `has/account-door-admin`).
    features = { ...ALL_ON, accountAdminTools: false };
    expect((await probeDoor(baseDoor()))["account-door-admin"]).toBe(false);
    // A key-only door has no consent screen to ask.
    features = { ...ALL_ON, accountDoorAccountCred: false };
    expect((await probeDoor(baseDoor({ kind: "personal", label: "personal-0.9.1", app: null, signIn: { how: "nostr", secretKey: "22".repeat(32) } })))["account-door-admin"]).toBe(false);
  });

  test("share-by-email: a door that takes an invite but sends no mail (409 no_mail on join) doesn't share by email", async () => {
    features = { ...ALL_ON, inviteMail: false };
    expect((await probeDoor(baseDoor()))["share-by-email"]).toBe(false);
  });

  test("share-by-email: no join route is false; an answer that is neither no_mail nor no_invite fails the run", async () => {
    features = { ...ALL_ON };
    try {
      for (const reply of [{ status: 404 }, { status: 405 }, { status: 404, body: { error: "not_found" } }]) {
        joinReply = reply;
        expect((await probeDoor(baseDoor()))["share-by-email"], JSON.stringify(reply)).toBe(false);
      }
      joinReply = { status: 404, body: { error: "invite_not_found" } };
      await expect(probeDoor(baseDoor())).rejects.toThrow(/invites\/join with a made-up code gave 404/);
      joinReply = { status: 400, body: { error: "invalid_code" } };
      await expect(probeDoor(baseDoor())).rejects.toThrow(/invites\/join with a made-up code gave 400/);
    } finally {
      joinReply = null;
    }
  });

  test("account-door-admin: an approved whole-account grant it can't take back fails the run", async () => {
    const cloud = baseDoor({ kind: "cloud", label: "cloud-0.9.1", accountMcp: `${origin}/mcp` });
    features = { ...ALL_ON, accountDoorAccountCred: false, accountAdminOAuth: true };
    try {
      revokeStatus = 503;
      revokedGrants = [];
      await expect(probeDoor(cloud)).rejects.toThrow(/revoke that app by hand/);
      // both tokens were still tried
      expect(revokedGrants.sort()).toEqual(["probe-access", "probe-refresh"]);
    } finally {
      revokeStatus = 200;
    }
  });

  test("probes use door.accountMcp rather than hardcoding /account/mcp", async () => {
    features = { ...ALL_ON };
    accountMcpPaths = [];
    const got = await probeDoor(baseDoor({ kind: "cloud", label: "cloud-0.9.1", accountMcp: `${origin}/mcp` }));
    expect(got["account-door-key"]).toBe(true);
    expect(got["account-door-account-credential"]).toBe(true);
    expect(got["share-a-vault"]).toBe(true);
    expect(accountMcpPaths.length).toBeGreaterThan(0);
    expect(accountMcpPaths.every((p) => p === "/mcp")).toBe(true);
  });
});

describe("a probe that gets no clear answer fails the run", () => {
  test("a 5xx from the door throws instead of recording the surface as absent", async () => {
    features = { ...ALL_ON };
    failPath = "/account/pubkeys";
    try {
      await expect(probeDoor(baseDoor())).rejects.toThrow(/GET \/account\/pubkeys gave 503/);
    } finally {
      failPath = "";
    }
  });

  test("a 5xx on OAuth discovery throws instead of skipping the consent contracts", async () => {
    features = { ...ALL_ON };
    failPath = "/.well-known/oauth-authorization-server";
    try {
      await expect(probeDoor(baseDoor())).rejects.toThrow(/oauth-authorization-server gave 503/);
    } finally {
      failPath = "";
    }
  });

  test("a door that refuses the route with 403 does not have it", async () => {
    features = { ...ALL_ON };
    forbidPath = "/account/vaults/v1/invites";
    try {
      expect((await probeDoor(baseDoor()))["share-by-email"]).toBe(false);
    } finally {
      forbidPath = "";
    }
  });
});

describe("lacks() reads door().has and throws on unknown ids", () => {
  test("reads boolean answers synchronously and throws on an unprobed id", () => {
    const file = join(tmpdir(), `door-probe-test-${randomBytes(4).toString("hex")}.json`);
    const prev = process.env.CONTRACT_DOOR;
    writeFileSync(
      file,
      JSON.stringify({
        ...baseDoor(),
        has: { "export-key": true, "share-by-email": false },
      }),
    );
    process.env.CONTRACT_DOOR = file;
    try {
      expect(lacks("export-key")).toBe(false);
      expect(lacks("share-by-email")).toBe(true);
      expect(() => lacks("unknown-id")).toThrow(/no probe answer for "unknown-id"/);
    } finally {
      if (prev === undefined) delete process.env.CONTRACT_DOOR;
      else process.env.CONTRACT_DOOR = prev;
      rmSync(file, { force: true });
    }
  });
});
