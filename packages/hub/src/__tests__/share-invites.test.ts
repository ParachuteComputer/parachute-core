// Sharing a vault with a friend (T-476; share-invites.ts, api-share-invites.ts; app docs/design/SHARING.md), through
// the hub's own fetch handler with a real hub.db: the owner invites by name with their key (account MCP), the friend
// reads the invite and accepts it with their key, the friend is a member and named, names answer only a vault's own
// people, and ending the share ends the friend's names read. Plus the doors that must stay shut.
import type { Database } from "bun:sqlite";
import { Database as SqliteDb } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { schnorr } from "@noble/curves/secp256k1.js";
import { shareInviteRateLimiter } from "../api-share-invites.ts";
import { removeChannelVault, upsertChannelVault } from "../channel-vaults.ts";
import { registerClient } from "../clients.ts";
import { CSRF_COOKIE_NAME } from "../csrf.ts";
import { ensureSharing, hubDbPath, openHubDb } from "../hub-db.ts";
import { hubFetch } from "../hub-server.ts";
import { setHubOrigin } from "../hub-settings.ts";
import { listInvites } from "../invites.ts";
import { setEmbeddedVaultPort } from "../services-manifest.ts";
import { recordTokenMint, signAccessToken } from "../jwt-sign.ts";
import { NOSTR_AUTH_KIND, type NostrEvent, nostrEventId } from "../nostr-event.ts";
import { bindPubkeyFromHttpAuth } from "../pubkey-links.ts";
import { SESSION_COOKIE_NAME, createSession } from "../sessions.ts";
import { rotateSigningKey } from "../signing-keys.ts";
import { createUser, upsertUserVault, vaultVerbsForUserVault } from "../users.ts";

const ORIGIN = "http://127.0.0.1:1939";
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const key = (byte: string) => {
  const secret = Uint8Array.from(Buffer.from(byte.repeat(32), "hex"));
  return { secret, pubkey: hex(schnorr.getPublicKey(secret)) };
};
const AARON = key("11");
const BO = key("22");
const STRANGER = key("33");

function signed(secret: Uint8Array, url: string, body: string, method = "POST"): string {
  const unsigned = {
    pubkey: hex(schnorr.getPublicKey(secret)),
    created_at: Math.floor(Date.now() / 1000),
    kind: NOSTR_AUTH_KIND,
    tags: [
      ["u", url],
      ["method", method],
      ...(body ? [["payload", createHash("sha256").update(body).digest("hex")]] : []),
    ],
    content: `${Math.random()}`,
  };
  const id = nostrEventId(unsigned);
  const event: NostrEvent = {
    ...unsigned,
    id,
    sig: hex(schnorr.sign(Uint8Array.from(Buffer.from(id, "hex")), secret)),
  };
  return `Nostr ${Buffer.from(JSON.stringify(event)).toString("base64url")}`;
}

let dir: string;
let db: Database;
let ownerId: string;
let fetchHub: (req: Request) => Promise<Response>;

beforeEach(async () => {
  shareInviteRateLimiter.reset();
  dir = mkdtempSync(join(tmpdir(), "phub-share-"));
  db = openHubDb(hubDbPath(dir));
  rotateSigningKey(db);
  writeFileSync(
    join(dir, "services.json"),
    JSON.stringify({
      services: [
        {
          name: "parachute-vault",
          port: 4101,
          paths: ["/vault/recipes", "/vault/journal"],
          health: "/health",
          version: "0.9.0",
        },
      ],
    }),
  );
  ownerId = (
    await createUser(db, "owner", "correct-horse-battery-staple", { passwordChanged: true })
  ).id;
  bindPubkeyFromHttpAuth(db, {
    userId: ownerId,
    pubkey: AARON.pubkey,
    proofEvent: "{}",
    proofEventId: "a".repeat(64),
    label: "test",
    now: new Date(),
  });
  const f = hubFetch(dir, { getDb: () => db, manifestPath: join(dir, "services.json") });
  fetchHub = async (req) => (await f(req)) as Response;
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

/** One account-MCP tool, signed by `who`'s key, or carried by a bearer. */
async function tool(
  who: { secret: Uint8Array } | { bearer: string },
  name: string,
  args: Record<string, unknown>,
) {
  const url = `${ORIGIN}/account/mcp`;
  const body = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name, arguments: args },
  });
  const authorization = "bearer" in who ? `Bearer ${who.bearer}` : signed(who.secret, url, body);
  const res = await fetchHub(
    new Request(url, {
      method: "POST",
      headers: {
        authorization,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body,
    }),
  );
  const text = await res.text();
  const json = JSON.parse(
    text.startsWith("{")
      ? text
      : (text.split("\n").find((l) => l.startsWith("data:")) ?? "data:{}").slice(5),
  ) as {
    result?: { isError?: boolean; content: { text: string }[] };
  };
  const inner = json.result?.content?.[0]?.text;
  return {
    status: res.status,
    isError: json.result?.isError === true || !json.result,
    body: inner
      ? (() => {
          try {
            return JSON.parse(inner);
          } catch {
            return inner;
          }
        })()
      : null,
  };
}

async function friendCall(path: "look" | "accept", code: unknown, signer?: { secret: Uint8Array }) {
  const url = `${ORIGIN}/account/invites/${path}`;
  const body = JSON.stringify({ code });
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (signer) headers.authorization = signed(signer.secret, url, body);
  const res = await fetchHub(new Request(url, { method: "POST", headers, body }));
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

const userOf = (pubkey: string) =>
  db
    .query<{ user_id: string }, [string]>("SELECT user_id FROM user_pubkeys WHERE pubkey = ?")
    .get(pubkey)?.user_id ?? null;

/** The vault now answers this machine only: a person elsewhere can't reach it, and the hub's own call still must. */
function hideVaultFromOutside() {
  const path = join(dir, "services.json");
  const m = JSON.parse(readFileSync(path, "utf8")) as { services: Record<string, unknown>[] };
  for (const service of m.services) service.publicExposure = "loopback";
  writeFileSync(path, JSON.stringify(m));
}

async function vaultToken(sub: string, vault = "recipes"): Promise<string> {
  return (
    await signAccessToken(db, {
      sub,
      scopes: [`vault:${vault}:read`, `vault:${vault}:write`],
      audience: `vault.${vault}`,
      clientId: "parachute-app",
      issuer: ORIGIN,
      ttlSeconds: 600,
    })
  ).token;
}

async function names(token: string, stamps: string[], vault = "recipes") {
  const q = stamps.map((s) => `by=${encodeURIComponent(s)}`).join("&");
  const res = await fetchHub(
    new Request(`${ORIGIN}/account/vaults/${vault}/names?${q}`, {
      headers: { authorization: `Bearer ${token}` },
    }),
  );
  return {
    status: res.status,
    body: (await res.json()) as { names?: Record<string, { name: string | null; you: boolean }> },
  };
}

async function invite(name = "Bo", from: string | undefined = "Aaron", role?: string) {
  const r = await tool(AARON, "invite-to-vault", {
    vault: "recipes",
    name,
    ...(from ? { from } : {}),
    ...(role !== undefined ? { role } : {}),
  });
  expect(r.isError, JSON.stringify(r.body)).toBe(false);
  return r.body as { id: string; role: string; code: string; url: string; expires_at: string };
}

describe("Aaron invites Bo to recipes; Bo accepts with his own key", () => {
  test("invite, look, accept: Bo is a member of recipes (never admin), named Bo; Aaron is Aaron", async () => {
    const inv = await invite();
    expect(inv.url).toBe(`${ORIGIN}/invite#${inv.code}`);
    expect(inv.code.length).toBeGreaterThanOrEqual(40);

    // Bo reads it first; nothing is used
    const look = await friendCall("look", inv.code);
    expect(look.status).toBe(200);
    expect(look.body).toMatchObject({
      vault: "recipes",
      from: "Aaron",
      name: "Bo",
      can: "read and write",
    });
    expect((await friendCall("look", inv.code)).status).toBe(200);

    // Aaron's list shows the open invite
    const before = await tool(AARON, "list-access", { vault: "recipes" });
    expect(before.body.invites).toEqual([
      { id: inv.id, name: "Bo", role: "member", expires_at: inv.expires_at },
    ]);

    const accepted = await friendCall("accept", inv.code, BO);
    expect(accepted.status).toBe(200);
    expect(accepted.body).toMatchObject({ vault: "recipes", from: "Aaron", name: "Bo" });
    const bo = userOf(BO.pubkey);
    expect(bo).not.toBeNull();
    expect(vaultVerbsForUserVault(db, bo!, "recipes")).toEqual(["read", "write"]);
    expect(vaultVerbsForUserVault(db, bo!, "journal")).toBeNull();

    // the list: Bo by name, the invite gone
    const after = await tool(AARON, "list-access", { vault: "recipes" });
    expect(after.body.invites).toEqual([]);
    expect(after.body.access).toEqual([
      expect.objectContaining({
        pubkey: BO.pubkey,
        vault: "recipes",
        role: "member",
        name: "Bo",
        granted_via: "invite",
      }),
    ]);

    // names: each reads the other by name, and themselves as you
    const asBo = await names(await vaultToken(bo!), [ownerId, bo!]);
    expect(asBo.status).toBe(200);
    expect(asBo.body.names).toEqual({
      [ownerId]: { name: "Aaron", you: false },
      [bo!]: { name: "Bo", you: true },
    });
    const asAaron = await names(await vaultToken(ownerId), [ownerId, bo!]);
    expect(asAaron.body.names).toEqual({
      [ownerId]: { name: "Aaron", you: true },
      [bo!]: { name: "Bo", you: false },
    });
  });

  test("the invite works once: a second accept, by Bo or anyone, is the one 404", async () => {
    const inv = await invite();
    expect((await friendCall("accept", inv.code, BO)).status).toBe(200);
    for (const k of [BO, STRANGER]) {
      const again = await friendCall("accept", inv.code, k);
      expect(again.status).toBe(404);
      expect(again.body.error).toBe("no_invite");
    }
    expect(userOf(STRANGER.pubkey)).toBeNull();
    expect((await friendCall("look", inv.code)).status).toBe(404);
  });

  test("two accepts at once: exactly one wins, the other is the 404 and gets no role", async () => {
    const inv = await invite();
    const both = await Promise.all([
      friendCall("accept", inv.code, BO),
      friendCall("accept", inv.code, STRANGER),
    ]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 404]);
    const members = [BO, STRANGER]
      .map((k) => userOf(k.pubkey))
      .filter((u) => u && vaultVerbsForUserVault(db, u, "recipes"));
    expect(members.length).toBe(1);
  });

  test("taken back, it opens nothing; a made-up code and a wrong-shaped one read the same 404", async () => {
    const inv = await invite();
    const back = await tool(AARON, "take-back-invite", { vault: "recipes", id: inv.id });
    expect(back.body).toMatchObject({ taken_back: true });
    for (const code of [inv.code, "A".repeat(43), 42, null, "../../etc"]) {
      expect((await friendCall("look", code)).status).toBe(404);
      expect((await friendCall("accept", code, BO)).status).toBe(404);
    }
    expect(userOf(BO.pubkey)).toBeNull();
  });

  test("accepting needs Bo's signature: unsigned, or signed for another address, is 401 and uses nothing", async () => {
    const inv = await invite();
    expect((await friendCall("accept", inv.code)).status).toBe(401);
    const body = JSON.stringify({ code: inv.code });
    const wrongU = signed(BO.secret, `${ORIGIN}/account/invites/look`, body);
    const res = await fetchHub(
      new Request(`${ORIGIN}/account/invites/accept`, {
        method: "POST",
        headers: { authorization: wrongU, "content-type": "application/json" },
        body,
      }),
    );
    expect(res.status).toBe(401);
    // and a signature over another body (another code) doesn't carry over
    const other = signed(
      BO.secret,
      `${ORIGIN}/account/invites/accept`,
      JSON.stringify({ code: "x".repeat(43) }),
    );
    const res2 = await fetchHub(
      new Request(`${ORIGIN}/account/invites/accept`, {
        method: "POST",
        headers: { authorization: other, "content-type": "application/json" },
        body,
      }),
    );
    expect(res2.status).toBe(401);
    expect((await friendCall("look", inv.code)).status).toBe(200);
  });

  test("the owner's own key accepting is refused and the invite stays open", async () => {
    const inv = await invite();
    expect((await friendCall("accept", inv.code, AARON)).status).toBe(404);
    expect((await friendCall("look", inv.code)).status).toBe(200);
  });

  test("ending the share: Bo is no longer a member, his names read is refused, and his old writes keep his name", async () => {
    const inv = await invite();
    await friendCall("accept", inv.code, BO);
    const bo = userOf(BO.pubkey)!;
    const token = await vaultToken(bo);
    expect((await names(token, [bo])).status).toBe(200);

    const ended = await tool(AARON, "revoke-access", { pubkey: BO.pubkey, vault: "recipes" });
    expect(ended.body).toMatchObject({ revoked: true });
    expect(vaultVerbsForUserVault(db, bo, "recipes")).toBeNull();
    expect((await names(token, [bo])).status).toBe(401);
    // Aaron still reads Bo's name on the stamps Bo left
    expect((await names(await vaultToken(ownerId), [bo])).body.names).toEqual({
      [bo]: { name: "Bo", you: false },
    });
  });
});

describe("who may invite", () => {
  test("Bo (a member) can't invite, list or take back; nor can a vault token's bearer or a key the hub doesn't know", async () => {
    const inv = await invite();
    await friendCall("accept", inv.code, BO);
    const second = await invite("Cy");
    for (const [name, args] of [
      ["invite-to-vault", { vault: "recipes", name: "Mallory" }],
      ["list-access", { vault: "recipes" }],
      ["take-back-invite", { vault: "recipes", id: second.id }],
    ] as const) {
      expect((await tool(BO, name, args)).isError, `${name} by Bo`).toBe(true);
      expect(
        (await tool({ bearer: await vaultToken(ownerId) }, name, args)).isError,
        `${name} by a vault token`,
      ).toBe(true);
      expect((await tool(STRANGER, name, args)).isError, `${name} by a stranger`).toBe(true);
    }
    expect((await friendCall("look", second.code)).status).toBe(200);
  });

  test("admin on one vault invites to that vault only: a member of recipes who runs journal can't invite to recipes", async () => {
    const CY = key("44");
    const cy = (
      await createUser(db, "cy", "correct-horse-battery-staple", {
        allowMulti: true,
        passwordChanged: true,
        assignedVaults: [],
      })
    ).id;
    bindPubkeyFromHttpAuth(db, {
      userId: cy,
      pubkey: CY.pubkey,
      proofEvent: "{}",
      proofEventId: "c".repeat(64),
      label: "test",
      now: new Date(),
    });
    expect(
      (await tool(AARON, "grant-access", { pubkey: CY.pubkey, vault: "journal", role: "write" }))
        .isError,
    ).toBe(false);
    expect(
      (await tool(AARON, "grant-access", { pubkey: CY.pubkey, vault: "recipes", role: "member" }))
        .isError,
    ).toBe(false);
    expect((await tool(CY, "invite-to-vault", { vault: "journal", name: "Dee" })).isError).toBe(
      false,
    );
    const toRecipes = await tool(CY, "invite-to-vault", { vault: "recipes", name: "Mallory" });
    expect(toRecipes.isError).toBe(true);
    const open = await tool(AARON, "list-access", { vault: "recipes" });
    expect(open.body.invites).toEqual([]);
  });

  test("a name is checked: empty, too long, a control character or 'You' is refused", async () => {
    for (const name of ["", "   ", "x".repeat(41), "Bo\u0000", "Bo‮", "you"]) {
      expect(
        (await tool(AARON, "invite-to-vault", { vault: "recipes", name })).isError,
        JSON.stringify(name),
      ).toBe(true);
    }
    expect((await tool(AARON, "invite-to-vault", { vault: "nope", name: "Bo" })).isError).toBe(
      true,
    );
  });
});

describe("a share invite is not an account invite", () => {
  test("the password page doesn't redeem it, and /api/invites doesn't list it", async () => {
    const inv = await invite();
    const page = await fetchHub(new Request(`${ORIGIN}/account/setup/${inv.code}`));
    expect(await page.text()).not.toContain("recipes");
    const post = await fetchHub(
      new Request(`${ORIGIN}/account/setup/${inv.code}`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "username=mallory&password=correct-horse-battery-staple-1&password_confirm=correct-horse-battery-staple-1",
      }),
    );
    expect(post.status).toBeGreaterThanOrEqual(400);
    expect(db.query("SELECT id FROM users WHERE username = 'mallory'").get()).toBeNull();
    expect(listInvites(db).map((i) => i.tokenHash)).not.toContain(inv.id);
    expect((await friendCall("look", inv.code)).status).toBe(200);
  });
});

describe("what the review found (round 1)", () => {
  const cyWith = async (roles: Record<string, "read" | "member" | "write">) => {
    const CY = key("44");
    for (const [vault, role] of Object.entries(roles)) {
      expect((await tool(AARON, "grant-access", { pubkey: CY.pubkey, vault, role })).isError).toBe(
        false,
      );
    }
    return { ...CY, id: userOf(CY.pubkey)! };
  };

  test("an invite holds only while its maker can run the vault: Cy's invite dies when Aaron takes Cy's role away", async () => {
    const cy = await cyWith({ recipes: "write" });
    const made = await tool(cy, "invite-to-vault", { vault: "recipes", name: "Dee" });
    expect(made.isError, JSON.stringify(made.body)).toBe(false);
    expect((await friendCall("look", made.body.code)).status).toBe(200);
    expect(
      (await tool(AARON, "revoke-access", { pubkey: cy.pubkey, vault: "recipes" })).body,
    ).toMatchObject({ revoked: true });
    expect((await friendCall("look", made.body.code)).status).toBe(404);
    expect((await friendCall("accept", made.body.code, STRANGER)).status).toBe(404);
    expect((await tool(AARON, "list-access", { vault: "recipes" })).body.invites).toEqual([]);
    expect(userOf(STRANGER.pubkey)).toBeNull();
  });

  test("someone already on the vault can't use an invite to change their role, and the invite stays open", async () => {
    const cy = await cyWith({ recipes: "read" });
    const inv = await invite("Cy");
    expect((await friendCall("accept", inv.code, cy)).status).toBe(404);
    expect(vaultVerbsForUserVault(db, cy.id, "recipes")).toEqual(["read"]);
    expect((await friendCall("look", inv.code)).status).toBe(200);
  });

  test("an invite at a lower role never lowers someone who runs the vault: Cy (write) stays admin, the invite stays open", async () => {
    const cy = await cyWith({ recipes: "write" });
    const inv = await invite("Cy", "Aaron", "read");
    expect((await friendCall("accept", inv.code, cy)).status).toBe(404);
    expect(vaultVerbsForUserVault(db, cy.id, "recipes")).toEqual(["read", "write", "admin"]);
    expect((await friendCall("look", inv.code)).body).toMatchObject({
      role: "read",
      can: "read only",
    });
  });

  test("a member can't invite at any role; one who runs the vault can't name a role there isn't; list-access shows each role", async () => {
    const cy = await cyWith({ recipes: "member" });
    for (const role of ["read", "member", "write"]) {
      const r = await tool(cy, "invite-to-vault", { vault: "recipes", name: "Dee", role });
      expect(r.isError, `member inviting at ${role}`).toBe(true);
    }
    for (const role of ["admin", "owner", "Write", "", 3, ["write"]]) {
      const r = await tool(AARON, "invite-to-vault", { vault: "recipes", name: "Dee", role });
      expect(r.isError, `role ${JSON.stringify(role)}`).toBe(true);
    }
    // nothing above made an invite
    expect((await tool(AARON, "list-access", { vault: "recipes" })).body.invites).toEqual([]);
    await invite("Rae", "Aaron", "read");
    await invite("Wes", "Aaron", "write");
    await invite("Mo", "Aaron");
    const listed = (await tool(AARON, "list-access", { vault: "recipes" })).body.invites as {
      name: string;
      role: string;
    }[];
    expect(listed.map((i) => [i.name, i.role])).toEqual([
      ["Rae", "read"],
      ["Wes", "write"],
      ["Mo", "member"],
    ]);
  });

  test("taking back is the vault's owner's: Cy, who runs journal, can't take back an invite to recipes", async () => {
    const cy = await cyWith({ journal: "write" });
    const inv = await invite();
    expect((await tool(cy, "take-back-invite", { vault: "recipes", id: inv.id })).isError).toBe(
      true,
    );
    expect((await friendCall("look", inv.code)).status).toBe(200);
  });

  test("an app's or an AI's connection (OAuth, account:vaults) can't invite or take back, and isn't shown the tools", async () => {
    const connector = (
      await signAccessToken(db, {
        sub: ownerId,
        scopes: ["account:vaults"],
        audience: "account",
        clientId: "claude-connector",
        issuer: ORIGIN,
        ttlSeconds: 600,
      })
    ).token;
    expect(
      (await tool({ bearer: connector }, "invite-to-vault", { vault: "recipes", name: "Mallory" }))
        .isError,
    ).toBe(true);
    const inv = await invite();
    expect(
      (await tool({ bearer: connector }, "take-back-invite", { vault: "recipes", id: inv.id }))
        .isError,
    ).toBe(true);
    expect((await friendCall("look", inv.code)).status).toBe(200);
    const url = `${ORIGIN}/account/mcp`;
    const res = await fetchHub(
      new Request(url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${connector}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
    );
    const text = await res.text();
    expect(text).toContain("list-access");
    expect(text).not.toContain("invite-to-vault");
  });

  test("the losing accept of two leaves no hub user behind for its key", async () => {
    const inv = await invite();
    const DEE = key("55");
    const both = await Promise.all([
      friendCall("accept", inv.code, BO),
      friendCall("accept", inv.code, DEE),
    ]);
    const lost = both[0].status === 200 ? DEE : BO;
    expect(userOf(lost.pubkey)).toBeNull();
  });

  test("a name may carry a joiner (Persian names, emoji sequences), not a bidi override", async () => {
    expect(
      (await tool(AARON, "invite-to-vault", { vault: "recipes", name: "می\u200cخواهم" })).isError,
    ).toBe(false);
    expect(
      (await tool(AARON, "invite-to-vault", { vault: "recipes", name: "Bo\u202e" })).isError,
    ).toBe(true);
  });
});

describe("names", () => {
  test("only a vault's people are named: someone with no tie to recipes is left out, and a token for another vault is refused", async () => {
    const outsider = (
      await createUser(db, "cy", "correct-horse-battery-staple", {
        allowMulti: true,
        passwordChanged: true,
        assignedVaults: ["journal"],
      })
    ).id;
    db.prepare("UPDATE users SET display_name = 'Cy' WHERE id = ?").run(outsider);
    const r = await names(await vaultToken(ownerId), [outsider, ownerId, "not-a-user"]);
    expect(Object.keys(r.body.names ?? {})).toEqual([ownerId]);
    expect((await names(await vaultToken(ownerId, "journal"), [ownerId])).status).toBe(401);
    expect((await names(await vaultToken(outsider), [ownerId])).status).toBe(401);
  });

  test("asked for no stamp, names names no one", async () => {
    expect((await names(await vaultToken(ownerId), [])).body.names).toEqual({});
  });

  test("the names route is exactly /account/vaults/<v>/names: a vault named names keeps its own routes, and a bad escape is a 404", async () => {
    const bad = await fetchHub(
      new Request(`${ORIGIN}/account/vaults/%E0/names`, {
        headers: { authorization: `Bearer ${await vaultToken(ownerId)}` },
      }),
    );
    expect(bad.status).toBe(404);
    // /account/vaults/names is the vault "names" itself, not the names read: without a credential, the account door's 401
    const names_ = await fetchHub(
      new Request(`${ORIGIN}/account/vaults/names`, { method: "DELETE" }),
    );
    expect(names_.status).not.toBe(404);
  });
});

describe("invite-to-vault roles and legacy migration", () => {
  test("supports read, member (default & explicit), and write with backward-compatible can labels", async () => {
    const readInv = await invite("Rae", "Aaron", "read");
    expect(readInv.role).toBe("read");
    expect((await friendCall("look", readInv.code)).body).toMatchObject({
      role: "read",
      can: "read only",
    });
    expect((await friendCall("accept", readInv.code, BO)).body).toMatchObject({
      role: "read",
      can: "read only",
    });
    expect(vaultVerbsForUserVault(db, userOf(BO.pubkey)!, "recipes")).toEqual(["read"]);

    const memberInv = await invite("Mo", "Aaron", "member");
    expect(memberInv.role).toBe("member");
    expect((await friendCall("look", memberInv.code)).body).toMatchObject({
      role: "member",
      can: "read and write",
    });
    const MO = key("66");
    expect((await friendCall("accept", memberInv.code, MO)).body).toMatchObject({
      role: "member",
      can: "read and write",
    });
    expect(vaultVerbsForUserVault(db, userOf(MO.pubkey)!, "recipes")).toEqual(["read", "write"]);

    const writeInv = await invite("Wi", "Aaron", "write");
    expect(writeInv.role).toBe("write");
    expect((await friendCall("look", writeInv.code)).body).toMatchObject({
      role: "write",
      can: "read, write and manage",
    });
    const WI = key("77");
    expect((await friendCall("accept", writeInv.code, WI)).body).toMatchObject({
      role: "write",
      can: "read, write and manage",
    });
    expect(vaultVerbsForUserVault(db, userOf(WI.pubkey)!, "recipes")).toEqual([
      "read",
      "write",
      "admin",
    ]);
  });

  test("refuses invalid role values on invite-to-vault", async () => {
    for (const role of ["admin", "owner", "", 42]) {
      expect(
        (await tool(AARON, "invite-to-vault", { vault: "recipes", name: "Bo", role })).isError,
        JSON.stringify(role),
      ).toBe(true);
    }
  });

  test("legacy share_invites rows with null role fall back to member; corrupt role fails closed", async () => {
    const inv = await invite("Legacy", "Aaron");
    db.prepare("UPDATE share_invites SET role = NULL WHERE id = ?").run(inv.id);
    expect((await friendCall("look", inv.code)).body).toMatchObject({
      role: "member",
      can: "read and write",
    });
    expect((await friendCall("accept", inv.code, BO)).body).toMatchObject({
      role: "member",
      can: "read and write",
    });
    expect(vaultVerbsForUserVault(db, userOf(BO.pubkey)!, "recipes")).toEqual(["read", "write"]);

    const corrupt = await invite("Bad", "Aaron");
    db.prepare("UPDATE share_invites SET role = 'superadmin' WHERE id = ?").run(corrupt.id);
    expect((await friendCall("look", corrupt.code)).status).toBe(404);
    expect((await friendCall("accept", corrupt.code, STRANGER)).status).toBe(404);
    expect(userOf(STRANGER.pubkey)).toBeNull();
  });

  test("ensureSharing idempotently adds role column to a pre-existing share_invites table", () => {
    const oldDb = new SqliteDb(":memory:");
    oldDb.exec(`
      CREATE TABLE users (id TEXT PRIMARY KEY);
      CREATE TABLE share_invites (
        id TEXT PRIMARY KEY,
        vault_name TEXT NOT NULL,
        invitee_name TEXT NOT NULL,
        created_by TEXT,
        expires_at TEXT NOT NULL,
        used_at TEXT,
        redeemed_user_id TEXT,
        revoked_at TEXT,
        created_at TEXT NOT NULL
      );
      INSERT INTO share_invites (id, vault_name, invitee_name, created_by, expires_at, created_at)
      VALUES ('legacy-1', 'recipes', 'Bo', NULL, '2999-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
    `);
    ensureSharing(oldDb);
    ensureSharing(oldDb); // idempotent second call
    const cols = (oldDb.query("PRAGMA table_info(share_invites)").all() as { name: string }[]).map(
      (c) => c.name,
    );
    expect(cols).toContain("role");
    expect(oldDb.query("SELECT role FROM share_invites WHERE id = 'legacy-1'").get()).toEqual({
      role: "member",
    });
    oldDb.close();
  });
});

describe("DELETE /account/vaults/<v>/membership", () => {
  test("guest leaves one vault via vault Bearer (read or member): 200, old token immediately 401, other vault intact", async () => {
    const bo = (
      await createUser(db, "bo", "correct-horse-battery-staple", {
        allowMulti: true,
        passwordChanged: true,
        assignedVaults: [],
      })
    ).id;
    upsertUserVault(db, bo, "recipes", "read");
    upsertUserVault(db, bo, "journal", "member");

    const recipesTok = (
      await signAccessToken(db, {
        sub: bo,
        scopes: ["vault:recipes:read"],
        audience: "vault.recipes",
        clientId: "parachute-app",
        issuer: ORIGIN,
        ttlSeconds: 600,
      })
    ).token;
    const journalTok = await vaultToken(bo, "journal");

    // A token for journal cannot leave recipes: a valid credential, for another vault.
    const wrongVault = await fetchHub(
      new Request(`${ORIGIN}/account/vaults/recipes/membership`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${journalTok}` },
      }),
    );
    expect(wrongVault.status).toBe(403);
    expect(vaultVerbsForUserVault(db, bo, "recipes")).toEqual(["read"]);

    // Leaving recipes with the recipes Bearer succeeds and revokes immediately.
    const left = await fetchHub(
      new Request(`${ORIGIN}/account/vaults/recipes/membership`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${recipesTok}` },
      }),
    );
    expect(left.status).toBe(200);
    expect(await left.json()).toEqual({ ok: true, left: "recipes" });
    expect(vaultVerbsForUserVault(db, bo, "recipes")).toBeNull();
    expect((await names(recipesTok, [bo], "recipes")).status).toBe(401);
    expect(
      (
        await fetchHub(
          new Request(`${ORIGIN}/account/vaults/recipes/membership`, {
            method: "DELETE",
            headers: { authorization: `Bearer ${recipesTok}` },
          }),
        )
      ).status,
    ).toBe(401);

    // Journal membership and token stay completely untouched.
    expect(vaultVerbsForUserVault(db, bo, "journal")).toEqual(["read", "write"]);
    expect((await names(journalTok, [bo], "journal")).status).toBe(200);
  });

  test("cookie session leaves with same-origin + CSRF (no wildcard CORS); missing CSRF or foreign origin refused", async () => {
    const bo = (
      await createUser(db, "bo-cookie", "correct-horse-battery-staple", {
        allowMulti: true,
        passwordChanged: true,
        assignedVaults: [],
      })
    ).id;
    upsertUserVault(db, bo, "recipes", "member");
    const sess = createSession(db, { userId: bo });
    const csrf = "a".repeat(32);
    const cookie = `${SESSION_COOKIE_NAME}=${sess.id}; ${CSRF_COOKIE_NAME}=${csrf}`;

    const noCsrf = await fetchHub(
      new Request(`${ORIGIN}/account/vaults/recipes/membership`, {
        method: "DELETE",
        headers: { cookie, origin: ORIGIN },
      }),
    );
    expect(noCsrf.status).toBe(403);

    const foreign = await fetchHub(
      new Request(`${ORIGIN}/account/vaults/recipes/membership`, {
        method: "DELETE",
        headers: { cookie, origin: "https://evil.example", "x-csrf-token": csrf },
      }),
    );
    expect(foreign.status).toBe(403);

    const ok = await fetchHub(
      new Request(`${ORIGIN}/account/vaults/recipes/membership`, {
        method: "DELETE",
        headers: { cookie, origin: ORIGIN, "x-csrf-token": csrf },
      }),
    );
    expect(ok.status).toBe(200);
    expect(ok.headers.get("access-control-allow-origin")).toBeNull();
    expect(vaultVerbsForUserVault(db, bo, "recipes")).toBeNull();
  });

  test("hub owner and the vault's maker are refused 403, even beside a co-admin; a non-owner write guest may leave", async () => {
    const ownerTok = await vaultToken(ownerId, "recipes");
    const ownerRes = await fetchHub(
      new Request(`${ORIGIN}/account/vaults/recipes/membership`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${ownerTok}` },
      }),
    );
    expect(ownerRes.status).toBe(403);
    expect(((await ownerRes.json()) as { error?: string }).error).toBe("owner_cannot_leave");

    // The person recorded in vault_owners (who made it) can't leave it.
    const creator = (
      await createUser(db, "creator", "correct-horse-battery-staple", {
        allowMulti: true,
        passwordChanged: true,
        assignedVaults: [],
      })
    ).id;
    upsertUserVault(db, creator, "recipes", "write");
    db.prepare(
      "INSERT OR REPLACE INTO vault_owners (vault_name, owner_user_id, created_at) VALUES ('recipes', ?, '2026-01-01T00:00:00.000Z')",
    ).run(creator);
    const creatorTok = await vaultToken(creator, "recipes");
    const soleRes = await fetchHub(
      new Request(`${ORIGIN}/account/vaults/recipes/membership`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${creatorTok}` },
      }),
    );
    expect(soleRes.status).toBe(403);
    expect(((await soleRes.json()) as { error?: string }).error).toBe("owner_cannot_leave");

    // A co-admin (write, not the maker) may leave; the maker still can't, with a co-admin beside them or not:
    // leaving would leave a vault_owners row naming a non-member, which a later erase reads as theirs.
    const coadmin = (
      await createUser(db, "coadmin", "correct-horse-battery-staple", {
        allowMulti: true,
        passwordChanged: true,
        assignedVaults: [],
      })
    ).id;
    upsertUserVault(db, coadmin, "recipes", "write");
    const coadminTok = await vaultToken(coadmin, "recipes");
    const beside = await fetchHub(
      new Request(`${ORIGIN}/account/vaults/recipes/membership`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${await vaultToken(creator, "recipes")}` },
      }),
    );
    expect(beside.status).toBe(403);
    expect(((await beside.json()) as { error?: string }).error).toBe("owner_cannot_leave");
    const coLeft = await fetchHub(
      new Request(`${ORIGIN}/account/vaults/recipes/membership`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${coadminTok}` },
      }),
    );
    expect(coLeft.status).toBe(200);
    expect(vaultVerbsForUserVault(db, coadmin, "recipes")).toBeNull();
    expect(vaultVerbsForUserVault(db, creator, "recipes")).toEqual(["read", "write", "admin"]);

    // Account admin Bearer works; read-only account Bearer is refused.
    const bo = (
      await createUser(db, "bo-acct", "correct-horse-battery-staple", {
        allowMulti: true,
        passwordChanged: true,
        assignedVaults: [],
      })
    ).id;
    upsertUserVault(db, bo, "journal", "member");
    const readAcctTok = (
      await signAccessToken(db, {
        sub: bo,
        scopes: ["account:self:read"],
        audience: "account",
        clientId: "parachute-app",
        issuer: ORIGIN,
        ttlSeconds: 600,
      })
    ).token;
    expect(
      (
        await fetchHub(
          new Request(`${ORIGIN}/account/vaults/journal/membership`, {
            method: "DELETE",
            headers: { authorization: `Bearer ${readAcctTok}` },
          }),
        )
      ).status,
    ).toBe(403);
    const adminAcctTok = (
      await signAccessToken(db, {
        sub: bo,
        scopes: ["account:self:admin"],
        audience: "account",
        clientId: "parachute-app",
        issuer: ORIGIN,
        ttlSeconds: 600,
      })
    ).token;
    expect(
      (
        await fetchHub(
          new Request(`${ORIGIN}/account/vaults/journal/membership`, {
            method: "DELETE",
            headers: { authorization: `Bearer ${adminAcctTok}` },
          }),
        )
      ).status,
    ).toBe(200);
    expect(vaultVerbsForUserVault(db, bo, "journal")).toBeNull();
  });

  test("only the person's own sign-in leaves: an app key, a narrowed credential or one with no level there can't", async () => {
    const bo = (
      await createUser(db, "bo-keys", "correct-horse-battery-staple", {
        allowMulti: true,
        passwordChanged: true,
        assignedVaults: [],
      })
    ).id;
    // write: a guest who runs journal beside its owner (not its maker), so he may make keys for it
    upsertUserVault(db, bo, "journal", "write");
    const leave = (token: string) =>
      fetchHub(
        new Request(`${ORIGIN}/account/vaults/journal/membership`, {
          method: "DELETE",
          headers: { authorization: `Bearer ${token}` },
        }),
      );
    // a key Bo made for an app (POST /account/keys), with his own sign-in
    const made = await fetchHub(
      new Request(`${ORIGIN}/account/keys`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${
            (
              await signAccessToken(db, {
                sub: bo,
                scopes: ["vault:journal:admin"],
                audience: "vault.journal",
                clientId: "parachute-app",
                issuer: ORIGIN,
                ttlSeconds: 600,
                vaultScope: ["journal"],
              })
            ).token
          }`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ name: "bo-reader", vault: "journal", can: "read" }),
      }),
    );
    expect(made.status, await made.clone().text()).toBe(201);
    const appKey = ((await made.json()) as { token: string }).token;
    const byApp = await leave(appKey);
    expect(byApp.status).toBe(403);
    expect(((await byApp.json()) as { message: string }).message).toContain(
      "made for an app or an agent",
    );
    // a sign-in held to part of the vault
    const narrowed = (
      await signAccessToken(db, {
        sub: bo,
        scopes: ["vault:journal:read"],
        audience: "vault.journal",
        clientId: "parachute-app",
        issuer: ORIGIN,
        ttlSeconds: 600,
        extraClaims: { permissions: { grant: "some-key" } },
      })
    ).token;
    expect((await leave(narrowed)).status).toBe(403);
    // a token Bo minted for a script, as `parachute auth mint-token` and POST /account/vault-token/<v> record it
    const script = await signAccessToken(db, {
      sub: bo,
      scopes: ["vault:journal:read"],
      audience: "vault.journal",
      clientId: "parachute-account",
      issuer: ORIGIN,
      ttlSeconds: 600,
    });
    recordTokenMint(db, {
      jti: script.jti,
      createdVia: "cli_mint",
      subject: "bo-keys",
      userId: bo,
      clientId: "parachute-account",
      scopes: ["vault:journal:read"],
      expiresAt: script.expiresAt,
    });
    const byScript = await leave(script.token);
    expect(byScript.status).toBe(403);
    expect(((await byScript.json()) as { message: string }).message).toContain("for a script");
    // the vault's audience but no level on it
    const levelless = (
      await signAccessToken(db, {
        sub: bo,
        scopes: ["profile"],
        audience: "vault.journal",
        clientId: "parachute-app",
        issuer: ORIGIN,
        ttlSeconds: 600,
      })
    ).token;
    expect((await leave(levelless)).status).toBe(403);
    // an app he signed in to by OAuth, whatever it was given and whatever it calls itself; an operator's own
    // registration of it changes nothing. A desktop app's return to this device is one any app here can claim.
    const oauth = async (clientName: string, redirect: string | string[], sameHub = false) => {
      const redirectUris = [redirect].flat();
      const { client } = registerClient(db, { redirectUris, clientName, sameHub });
      return (
        await signAccessToken(db, {
          sub: bo,
          scopes: ["vault:journal:read", "vault:journal:write"],
          audience: "vault.journal",
          clientId: client.clientId,
          issuer: ORIGIN,
          ttlSeconds: 600,
        })
      ).token;
    };
    for (const token of [
      await oauth("Notes helper", "https://helper.example/cb"),
      await oauth("Notes helper", "https://helper.example/cb", true),
      await oauth("Parachute", "https://helper.example/cb"),
      await oauth("Parachute", "http://localhost:4000/cb"),
      await oauth("Parachute", ["https://app.parachute.computer/cb", "http://127.0.0.1:4000/cb"]),
    ]) {
      const byOther = await leave(token);
      expect(byOther.status).toBe(403);
      expect(((await byOther.json()) as { message: string }).message).toContain("another app");
    }
    // a hub with no origin of its own set goes by the request's Host, which an app picks: that isn't this hub's address
    const evil = await signAccessToken(db, {
      sub: bo,
      scopes: ["vault:journal:read"],
      audience: "vault.journal",
      clientId: registerClient(db, {
        redirectUris: ["https://evil.example/cb"],
        clientName: "Parachute",
      }).client.clientId,
      issuer: "https://evil.example",
      ttlSeconds: 600,
    });
    const byHost = await fetchHub(
      new Request("https://evil.example/account/vaults/journal/membership", {
        method: "DELETE",
        headers: { authorization: `Bearer ${evil.token}` },
      }),
    );
    expect(byHost.status).toBe(403);
    // an embedded hub goes by the address serve gave it, whatever an older setting says: its own web app there is him
    setHubOrigin(db, "https://old.example");
    const embedded = hubFetch(dir, {
      getDb: () => db,
      manifestPath: join(dir, "services.json"),
      issuer: "https://hub.example",
      embedded: { vaultPort: 4101, acceptedIssuers: [], vaultAnswers: () => true, ready: () => true } as never,
    });
    upsertUserVault(db, bo, "recipes", "read");
    const onHub = await signAccessToken(db, {
      sub: bo,
      scopes: ["vault:recipes:read"],
      audience: "vault.recipes",
      clientId: registerClient(db, {
        redirectUris: ["https://hub.example/oauth/callback"],
        clientName: "Parachute",
      }).client.clientId,
      issuer: "https://hub.example",
      ttlSeconds: 600,
    });
    const there = await embedded(
      new Request("https://hub.example/account/vaults/recipes/membership", {
        method: "DELETE",
        headers: { authorization: `Bearer ${onHub.token}` },
      }),
    );
    expect(there?.status, await there?.clone().text()).toBe(200);
    setHubOrigin(db, null);
    setEmbeddedVaultPort(undefined); // process-wide: the other tests aren't embedded
    // Parachute's own web app, whose sign-in only Parachute can receive, is him
    const own = await oauth("Parachute", "https://app.parachute.computer/oauth/callback");
    // nothing of that ended his membership; his own sign-in does
    expect(vaultVerbsForUserVault(db, bo, "journal")).toEqual(["read", "write", "admin"]);
    expect((await leave(own)).status).toBe(200);
    expect(vaultVerbsForUserVault(db, bo, "journal")).toBeNull();
  });

  test("a person leaves with their own key's signature, for this vault and once; a key the hub doesn't know can't", async () => {
    const invited = await tool(AARON, "invite-to-vault", { vault: "recipes", name: "Bo", role: "read" });
    const code = (invited.body as { code: string }).code;
    expect((await friendCall("accept", code, BO)).status).toBe(200);
    const bo = userOf(BO.pubkey)!;
    const at = (v: string) => `${ORIGIN}/account/vaults/${v}/membership`;
    const leave = (authorization: string) =>
      fetchHub(new Request(at("recipes"), { method: "DELETE", headers: { authorization } }));
    expect((await leave(signed(STRANGER.secret, at("recipes"), "", "DELETE"))).status).toBe(401);
    expect((await leave(signed(BO.secret, at("journal"), "", "DELETE"))).status).toBe(401);
    expect((await leave(signed(BO.secret, at("recipes"), "", "POST"))).status).toBe(401);
    expect(vaultVerbsForUserVault(db, bo, "recipes")).toEqual(["read"]);
    const mine = signed(BO.secret, at("recipes"), "", "DELETE");
    const left = await leave(mine);
    expect(left.status).toBe(200);
    expect(left.headers.get("access-control-allow-origin")).toBe("*");
    expect(vaultVerbsForUserVault(db, bo, "recipes")).toBeNull();
    expect((await leave(mine)).status).toBe(401);
    expect((await leave(signed(BO.secret, at("recipes"), "", "DELETE"))).status).toBe(404);
    expect((await leave(signed(AARON.secret, at("recipes"), "", "DELETE"))).status).toBe(403);
  });

  test("leaving ends what the owner ending the membership ends: their keys, and the vault's grant for a typed one", async () => {
    // the vault, stood in for: takes each grant filing and records every call the hub makes to it
    const calls: string[] = [];
    const callers: string[] = [];
    const vault = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        calls.push(`${req.method} ${new URL(req.url).pathname}`);
        const jwt = (req.headers.get("authorization") ?? "").replace(/^Bearer /, "");
        if (new URL(req.url).pathname.includes("/api/grants/") && req.method === "DELETE") {
          callers.push(
            JSON.parse(Buffer.from(jwt.split(".")[1] ?? "", "base64url").toString()).sub,
          );
        }
        return new Response("{}", {
          status: req.method === "PUT" ? 201 : 200,
          headers: { "content-type": "application/json" },
        });
      },
    });
    try {
      writeFileSync(
        join(dir, "services.json"),
        JSON.stringify({
          services: [
            {
              name: "parachute-vault",
              port: vault.port,
              paths: ["/vault/recipes", "/vault/journal"],
              health: "/health",
              version: "0.9.0",
            },
          ],
        }),
      );
      // Wes runs recipes beside its owner (`write`, not its maker) and made a key held to one type, and an app key
      const wes = (
        await createUser(db, "wes", "correct-horse-battery-staple", {
          allowMulti: true,
          passwordChanged: true,
          assignedVaults: [],
        })
      ).id;
      upsertUserVault(db, wes, "recipes", "write");
      const admin = (
        await signAccessToken(db, {
          sub: wes,
          scopes: ["vault:recipes:admin"],
          audience: "vault.recipes",
          clientId: "parachute-app",
          issuer: ORIGIN,
          ttlSeconds: 600,
          vaultScope: ["recipes"],
        })
      ).token;
      const mint = (body: Record<string, unknown>) =>
        fetchHub(
          new Request(`${ORIGIN}/account/keys`, {
            method: "POST",
            headers: { authorization: `Bearer ${admin}`, "content-type": "application/json" },
            body: JSON.stringify(body),
          }),
        );
      const typed = await mint({
        name: "wes-ai",
        vault: "recipes",
        can: "write",
        types: ["recipe"],
        kind: "agent",
      });
      expect(typed.status, await typed.clone().text()).toBe(201);
      const plain = await mint({ name: "wes-app", vault: "recipes", can: "read" });
      expect(plain.status, await plain.clone().text()).toBe(201);
      const jtis = db
        .query<{ jti: string }, []>("SELECT jti FROM keys WHERE name IN ('wes-ai', 'wes-app')")
        .all()
        .map((r) => r.jti);
      expect(jtis.length).toBe(2);
      calls.length = 0;
      hideVaultFromOutside();

      const left = await fetchHub(
        new Request(`${ORIGIN}/account/vaults/recipes/membership`, {
          method: "DELETE",
          headers: { authorization: `Bearer ${await vaultToken(wes, "recipes")}` },
        }),
      );
      expect(left.status).toBe(200);
      expect(vaultVerbsForUserVault(db, wes, "recipes")).toBeNull();
      // both keys revoked at the hub, and the vault told to end the typed key's grant (as statements' person row does)
      for (const jti of jtis) {
        expect(
          db
            .query<{ revoked_at: string | null }, [string]>(
              "SELECT revoked_at FROM tokens WHERE jti = ?",
            )
            .get(jti)?.revoked_at,
        ).not.toBeNull();
      }
      expect(calls.filter((c) => c.includes("/api/grants/"))).toEqual([
        "DELETE /vault/recipes/api/grants/wes-ai",
      ]);
      // made in the door's own name, never as Wes, who no longer runs recipes
      expect(callers).toEqual(["hub-internal"]);
      // and the vault hears of the revoked keys at once (the same push revoke-access makes)
      expect(calls).toContain("POST /internal/revocations");
    } finally {
      vault.stop(true);
    }
  });

  test("revoke-access ends the same as leaving: the person's keys, and the vault's grant for a typed one", async () => {
    const calls: string[] = [];
    const callers: string[] = [];
    const vault = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        calls.push(`${req.method} ${new URL(req.url).pathname}`);
        if (req.method === "DELETE" && new URL(req.url).pathname.includes("/api/grants/")) {
          const jwt = (req.headers.get("authorization") ?? "").replace(/^Bearer /, "");
          callers.push(
            JSON.parse(Buffer.from(jwt.split(".")[1] ?? "", "base64url").toString()).sub,
          );
        }
        return new Response("{}", {
          status: req.method === "PUT" ? 201 : 200,
          headers: { "content-type": "application/json" },
        });
      },
    });
    try {
      writeFileSync(
        join(dir, "services.json"),
        JSON.stringify({
          services: [
            {
              name: "parachute-vault",
              port: vault.port,
              paths: ["/vault/recipes", "/vault/journal"],
              health: "/health",
              version: "0.9.0",
            },
          ],
        }),
      );
      // Aaron lets Dee run recipes beside him (write); she makes a key held to one type
      const DEE = key("66");
      expect(
        (await tool(AARON, "grant-access", { pubkey: DEE.pubkey, vault: "recipes", role: "write" }))
          .isError,
      ).toBe(false);
      const dee = userOf(DEE.pubkey)!;
      const admin = (
        await signAccessToken(db, {
          sub: dee,
          scopes: ["vault:recipes:admin"],
          audience: "vault.recipes",
          clientId: "parachute-app",
          issuer: ORIGIN,
          ttlSeconds: 600,
          vaultScope: ["recipes"],
        })
      ).token;
      const typed = await fetchHub(
        new Request(`${ORIGIN}/account/keys`, {
          method: "POST",
          headers: { authorization: `Bearer ${admin}`, "content-type": "application/json" },
          body: JSON.stringify({
            name: "dee-ai",
            vault: "recipes",
            can: "write",
            types: ["recipe"],
            kind: "agent",
          }),
        }),
      );
      expect(typed.status, await typed.clone().text()).toBe(201);
      calls.length = 0;
      hideVaultFromOutside();
      // Cy, who runs recipes beside Aaron (write, not its owner), ends Dee's membership
      const CY = key("44");
      expect(
        (await tool(AARON, "grant-access", { pubkey: CY.pubkey, vault: "recipes", role: "write" }))
          .isError,
      ).toBe(false);
      const revoked = await tool(CY, "revoke-access", { pubkey: DEE.pubkey, vault: "recipes" });
      expect(revoked.body).toMatchObject({ revoked: true });
      expect(vaultVerbsForUserVault(db, dee, "recipes")).toBeNull();
      expect(calls.filter((c) => c.includes("/api/grants/"))).toEqual([
        "DELETE /vault/recipes/api/grants/dee-ai",
      ]);
      // asked in the door's own name, not as Cy (a caller may have revoked themself)
      expect(callers).toEqual(["hub-internal"]);
    } finally {
      vault.stop(true);
    }
  });

  test("someone a live channel binding let in leaves by leaving the channel (409); once it's detached, they can leave", async () => {
    const cy = (
      await createUser(db, "cy-channel", "correct-horse-battery-staple", {
        allowMulti: true,
        passwordChanged: true,
        assignedVaults: [],
      })
    ).id;
    upsertChannelVault(db, {
      relayHost: "relay.example",
      channelId: "c1",
      vault: "recipes",
      mode: "sync",
    });
    upsertUserVault(db, cy, "recipes", "member", () => new Date(), {
      grantedVia: "channel:relay.example:c1",
    });
    const leave = async () =>
      fetchHub(
        new Request(`${ORIGIN}/account/vaults/recipes/membership`, {
          method: "DELETE",
          headers: { authorization: `Bearer ${await vaultToken(cy, "recipes")}` },
        }),
      );
    const bound = await leave();
    expect(bound.status).toBe(409);
    expect(((await bound.json()) as { error: string }).error).toBe("channel_member");
    expect(vaultVerbsForUserVault(db, cy, "recipes")).toEqual(["read", "write"]);
    // frozen, the binding only waits: set back to sync it files its roster again, so still 409
    upsertChannelVault(db, {
      relayHost: "relay.example",
      channelId: "c1",
      vault: "recipes",
      mode: "frozen",
    });
    expect((await leave()).status).toBe(409);
    // the binding detached, nothing writes the row again: it is left like any other, not stuck
    removeChannelVault(db, "relay.example", "c1");
    expect((await leave()).status).toBe(200);
    expect(vaultVerbsForUserVault(db, cy, "recipes")).toBeNull();
  });

  test("OPTIONS preflight, 405 on wrong method, and 400 on malformed escape", async () => {
    const opt = await fetchHub(
      new Request(`${ORIGIN}/account/vaults/recipes/membership`, { method: "OPTIONS" }),
    );
    expect(opt.status).toBe(204);
    expect(opt.headers.get("access-control-allow-methods")).toContain("DELETE");

    const post = await fetchHub(
      new Request(`${ORIGIN}/account/vaults/recipes/membership`, { method: "POST" }),
    );
    expect(post.status).toBe(405);

    const bad = await fetchHub(
      new Request(`${ORIGIN}/account/vaults/%E0/membership`, { method: "DELETE" }),
    );
    expect(bad.status).toBe(400);
  });
});
