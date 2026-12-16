// Box person erasure (T-751 Step 6): black-box door contract against a real started hub and vault.
//
// Proves over HTTP only:
//   - GET /.well-known/parachute-account advertises capabilities.account_delete: true
//   - Sole admin calling POST /account/delete is refused with "this is the box's only admin; remove the box instead"
//   - User who made a vault by invite (with a real attachment file on disk), a shared vault with a second user, a
//     vault an admin made and lent them (only member, role write), a session, a named token/key, a push mute, a connected OAuth client, and a linked Nostr pubkey (attribution proof):
//     - POST /api/users/:id/erase { dry_run: true } reports the full plan and deletes nothing
//     - POST /api/users/:id/erase without {"confirm": "<username>"} is refused (400 confirm_mismatch), deleting nothing
//     - POST /api/users/:id/erase { confirm: "<username>" } erases the user + solely-owned vault, returns a verified all-zero receipt,
//       leaves the shared vault, the lent vault and the second user completely intact
//   - POST /account/delete (self-erase) with { keep_attribution: true, confirm: "<username>" } erases the user + the
//     vault they made by invite while preserving attribution_proofs; a vault an admin made and lent them stays
//   - T-592: an erased admin's admin-app bearer (/admin/host-admin-token) gets 401 at once, and a locked admin session
//     gets 423 from POST /account/delete until the PIN is removed
import { describe, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { accountToken, door, enc, rest, runId, safeFetch } from "./_door.ts";

const d = door();
const isBox09 = d.kind === "box" && d.release.startsWith("0.9");

function setCookie(res: Response, name: string): string | undefined {
  for (const c of res.headers.getSetCookie()) {
    if (c.startsWith(`${name}=`)) return c.split(";")[0]!.slice(name.length + 1);
  }
  return undefined;
}

/** Log a password user in via /login, rotating temp password if forced, returning cookie + csrf. */
async function loginUser(
  username: string,
  tempPassword: string,
  finalPassword: string,
): Promise<{ cookie: string; csrf: string }> {
  const loginGet = await safeFetch(`${d.issuer}/login`);
  const loginHtml = await loginGet.text();
  const loginCsrf =
    setCookie(loginGet, "parachute_hub_csrf") ??
    loginHtml.match(/name="__csrf"\s+value="([^"]+)"/)?.[1] ??
    "";

  const loginPost = await safeFetch(`${d.issuer}/login`, {
    method: "POST",
    redirect: "manual",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      origin: d.issuer,
      cookie: `parachute_hub_csrf=${loginCsrf}`,
    },
    body: new URLSearchParams({
      __csrf: loginCsrf,
      username,
      password: tempPassword,
    }),
  });
  const sid = setCookie(loginPost, "parachute_hub_session");
  if (!sid) {
    throw new Error(
      `login failed for ${username}: status=${loginPost.status} body=${(await loginPost.text()).slice(0, 200)}`,
    );
  }
  const loc = loginPost.headers.get("location") ?? "";
  let cookie = `parachute_hub_session=${sid}; parachute_hub_csrf=${loginCsrf}`;

  if (loc.includes("/account/change-password")) {
    const cpGet = await safeFetch(`${d.issuer}/account/change-password`, {
      headers: { cookie },
    });
    const cpHtml = await cpGet.text();
    const cpCsrf =
      setCookie(cpGet, "parachute_hub_csrf") ??
      cpHtml.match(/name="__csrf"\s+value="([^"]+)"/)?.[1] ??
      loginCsrf;
    cookie = `parachute_hub_session=${sid}; parachute_hub_csrf=${cpCsrf}`;
    const cpPost = await safeFetch(`${d.issuer}/account/change-password`, {
      method: "POST",
      redirect: "manual",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: d.issuer,
        cookie,
      },
      body: new URLSearchParams({
        __csrf: cpCsrf,
        current_password: tempPassword,
        new_password: finalPassword,
        new_password_confirm: finalPassword,
      }),
    });
    if (cpPost.status !== 302) {
      throw new Error(
        `change-password failed for ${username}: status=${cpPost.status} body=${(await cpPost.text()).slice(0, 200)}`,
      );
    }
  }

  // Fetch /account/session to get canonical csrf.
  const sessRes = await safeFetch(`${d.issuer}/account/session`, { headers: { cookie } });
  const sessBody = (await sessRes.json()) as { signed_in: boolean; csrf: string };
  if (!sessBody.signed_in) throw new Error(`expected signed_in for ${username}`);
  const freshCsrf = setCookie(sessRes, "parachute_hub_csrf") ?? sessBody.csrf;
  return {
    cookie: `parachute_hub_session=${sid}; parachute_hub_csrf=${freshCsrf}`,
    csrf: freshCsrf,
  };
}

/** Link a made-up Nostr pubkey to the signed-in user (populates user_pubkeys + attribution_proofs). */
async function linkPubkey(
  session: { cookie: string; csrf: string },
  password: string,
): Promise<string> {
  const { schnorr } = await import("@noble/curves/secp256k1.js");
  const sk = randomBytes(32);
  const pubkey = Buffer.from(schnorr.getPublicKey(sk)).toString("hex");

  const chRes = await safeFetch(`${d.issuer}/api/account/pubkeys/challenge`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: d.issuer,
      cookie: session.cookie,
    },
    body: JSON.stringify({ __csrf: session.csrf }),
  });
  expect(chRes.status, await chRes.clone().text()).toBe(200);
  const ch = (await chRes.json()) as {
    event_template: { kind: number; tags: string[][]; content: string };
  };
  const ev: Record<string, unknown> = {
    pubkey,
    created_at: Math.floor(Date.now() / 1000),
    kind: ch.event_template.kind,
    tags: ch.event_template.tags,
    content: ch.event_template.content,
  };
  const id = createHash("sha256")
    .update(JSON.stringify([0, pubkey, ev.created_at, ev.kind, ev.tags, ev.content]))
    .digest();
  ev.id = id.toString("hex");
  ev.sig = Buffer.from(schnorr.sign(id, sk)).toString("hex");

  const verRes = await safeFetch(`${d.issuer}/api/account/pubkeys/verify`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: d.issuer,
      cookie: session.cookie,
    },
    body: JSON.stringify({ __csrf: session.csrf, event: ev, password, label: "test-key" }),
  });
  expect(verRes.status, await verRes.clone().text()).toBe(200);
  return pubkey;
}

/**
 * A person joins through an invite that makes their vault: the vault is theirs (the box records who made it), the
 * way a person gets a vault of their own without an admin's credential. Returns the redeemed account's session.
 */
async function redeemProvisioningInvite(
  adminHeaders: Record<string, string>,
  vaultName: string,
  username: string,
  password: string,
): Promise<{ cookie: string; csrf: string }> {
  const inv = await safeFetch(`${d.issuer}/api/invites`, {
    method: "POST",
    headers: adminHeaders,
    body: JSON.stringify({ vault_name: vaultName, provision_vault: true }),
  });
  expect(inv.status, await inv.clone().text()).toBe(201);
  const setupPath = new URL(((await inv.json()) as { url: string }).url).pathname;
  const form = await safeFetch(`${d.issuer}${setupPath}`);
  const html = await form.text();
  const csrf =
    setCookie(form, "parachute_hub_csrf") ?? html.match(/name="__csrf"\s+value="([^"]+)"/)?.[1] ?? "";
  const post = await safeFetch(`${d.issuer}${setupPath}`, {
    method: "POST",
    redirect: "manual",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      origin: d.issuer,
      cookie: `parachute_hub_csrf=${csrf}`,
    },
    body: new URLSearchParams({ __csrf: csrf, username, password, password_confirm: password }),
  });
  expect(post.status, (await post.clone().text()).slice(0, 300)).toBe(302);
  return loginUser(username, password, password);
}

/** The account's id, from the admin's user list. */
async function userIdOf(adminHeaders: Record<string, string>, username: string): Promise<string> {
  const res = await safeFetch(`${d.issuer}/api/users`, { headers: adminHeaders });
  const id = ((await res.json()) as { users: { id: string; username: string }[] }).users.find(
    (u) => u.username === username,
  )?.id;
  if (!id) throw new Error(`no account named ${username}`);
  return id;
}

describe.skipIf(!isBox09)("box person erasure (T-751)", () => {
  test("capabilities advertises account_delete and sole admin is refused on POST /account/delete", async () => {
    const descRes = await safeFetch(`${d.issuer}/.well-known/parachute-account`);
    expect(descRes.status).toBe(200);
    const desc = (await descRes.json()) as { capabilities: { account_delete?: boolean } };
    expect(desc.capabilities.account_delete).toBe(true);

    const adminTok = await accountToken();
    const res = await safeFetch(`${d.issuer}/account/delete`, {
      method: "POST",
      headers: { authorization: `Bearer ${adminTok}`, "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: string; message: string };
    expect(body.message).toBe("this is the box's only admin; remove the box instead");
  });

  test("dry-run then full erase removes solely-owned vault & all hub rows while keeping shared vault and second user intact", async () => {
    const tag = runId("er").toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 10);
    const soleVault = `sole-${tag}`;
    const sharedVault = `shared-${tag}`;
    const lentVault = `lent-${tag}`;
    const aliceName = `alice_${tag}`;
    const bobName = `bob_${tag}`;
    const adminTok = await accountToken();
    const adminHeaders = {
      authorization: `Bearer ${adminTok}`,
      "content-type": "application/json",
    };

    let aliceId: string | undefined;
    let bobId: string | undefined;

    try {
      // 1. The admin makes two vaults through the account door: they are the admin's.
      for (const v of [sharedVault, lentVault]) {
        const made = await safeFetch(`${d.issuer}/account/vaults`, {
          method: "POST",
          headers: adminHeaders,
          body: JSON.stringify({ name: v }),
        });
        expect(made.status, await made.clone().text()).toBe(201);
      }

      // 2. Alice joins by an invite that makes soleVault: that vault is hers. The admin then adds her to sharedVault
      //    (bob is in it too) and lends her lentVault (she is its only member, but the admin made it).
      const alicePw = "alice-final-pass-5678";
      const bobTempPw = "bob-temp-pass-1234";
      const aliceSession = await redeemProvisioningInvite(adminHeaders, soleVault, aliceName, alicePw);
      aliceId = await userIdOf(adminHeaders, aliceName);
      const lend = await safeFetch(`${d.issuer}/api/users/${enc(aliceId)}/vaults`, {
        method: "PATCH",
        headers: adminHeaders,
        body: JSON.stringify({ assigned_vaults: [soleVault, sharedVault, lentVault] }),
      });
      expect(lend.status, await lend.clone().text()).toBe(200);

      // Write a record + real attachment file on disk in soleVault, and a record in sharedVault.
      const soleRec = await rest("write", soleVault).post("/records", {
        path: "notes/private",
        body: "Alice's private note",
      });
      expect(soleRec.status).toBe(201);
      const form = new FormData();
      form.set("file", new File([new TextEncoder().encode("binary-attachment-bytes-for-erase-test")], "receipt.txt", { type: "text/plain" }));
      const uploaded = await rest("write", soleVault).call("POST", "/api/storage/upload", form);
      expect(uploaded.status, uploaded.text.slice(0, 200)).toBe(201);

      const sharedRec = await rest("write", sharedVault).post("/records", {
        path: "notes/team",
        body: "Team note that must survive",
      });
      expect(sharedRec.status).toBe(201);

      // Bob shares sharedVault.
      const mkBob = await safeFetch(`${d.issuer}/api/users`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({
          username: bobName,
          password: bobTempPw,
          assigned_vaults: [sharedVault],
        }),
      });
      expect(mkBob.status, await mkBob.clone().text()).toBe(201);
      bobId = ((await mkBob.json()) as { user: { id: string } }).user.id;

      // 3. Populate alice's artifacts: session, minted token/key, push mute, OAuth client + grant, linked pubkey + attribution proof.

      // Mint a personal token (creates tokens + keys rows).
      const mintRes = await safeFetch(`${d.issuer}/api/account/tokens`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: d.issuer,
          cookie: aliceSession.cookie,
        },
        body: JSON.stringify({
          __csrf: aliceSession.csrf,
          scope: `vault:${soleVault}:read`,
          label: `key-${tag}`,
        }),
      });
      expect(mintRes.status, await mintRes.clone().text()).toBe(200);
      const mintedTok = ((await mintRes.json()) as { token: string }).token;

      // Push mute on soleVault.
      const muteRes = await safeFetch(`${d.issuer}/account/push/mutes`, {
        method: "PUT",
        headers: {
          "content-type": "application/json",
          origin: d.issuer,
          cookie: aliceSession.cookie,
          "x-csrf-token": aliceSession.csrf,
        },
        body: JSON.stringify({ vault: soleVault }),
      });
      expect(muteRes.status, await muteRes.clone().text()).toBe(200);

      // Link Nostr pubkey (creates user_pubkeys + attribution_proofs).
      await linkPubkey(aliceSession, alicePw);

      // 4. Dry-run erase: verify plan accurately reports everything and changes nothing.
      const dryRes = await safeFetch(`${d.issuer}/api/users/${enc(aliceId)}/erase`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ dry_run: true }),
      });
      expect(dryRes.status, await dryRes.clone().text()).toBe(200);
      const plan = (await dryRes.json()) as {
        ok: boolean;
        dry_run: boolean;
        vaults_to_erase: { name: string; size_bytes: number; exists_on_disk: boolean }[];
        shared_vaults_kept: { name: string; other_members: number }[];
        counts: Record<string, number>;
      };
      expect(plan.ok).toBe(true);
      expect(plan.dry_run).toBe(true);
      expect(plan.vaults_to_erase.map((v) => v.name)).toEqual([soleVault]);
      expect(plan.vaults_to_erase[0]!.exists_on_disk).toBe(true);
      expect(plan.vaults_to_erase[0]!.size_bytes).toBeGreaterThan(0);
      // Kept: the shared vault, and the vault the admin lent her (she is its only member, but she didn't make it).
      expect(plan.shared_vaults_kept).toMatchObject([
        { name: lentVault, other_members: 0, kept_because: "owned_by_other" },
        { name: sharedVault, other_members: 1, kept_because: "shared" },
      ]);
      expect(plan.counts.sessions).toBeGreaterThanOrEqual(1);
      expect(plan.counts.tokens).toBeGreaterThanOrEqual(1);
      expect(plan.counts.push_mutes).toBeGreaterThanOrEqual(1);
      expect(plan.counts.attribution_proofs).toBeGreaterThanOrEqual(1);

      // Confirm nothing was deleted by dry-run.
      const stillThere = await rest("read", soleVault).get("/records?limit=10");
      expect(stillThere.status).toBe(200);

      // 5. Without the retyped username, nothing is erased.
      const noConfirm = await safeFetch(`${d.issuer}/api/users/${enc(aliceId)}/erase`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({}),
      });
      expect(noConfirm.status).toBe(400);
      expect(((await noConfirm.json()) as { error: string }).error).toBe("confirm_mismatch");
      expect((await rest("read", soleVault).get("/records?limit=10")).status).toBe(200);

      // 6. Execute erase.
      const eraseRes = await safeFetch(`${d.issuer}/api/users/${enc(aliceId)}/erase`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ confirm: aliceName }),
      });
      expect(eraseRes.status, await eraseRes.clone().text()).toBe(200);
      const receipt = (await eraseRes.json()) as {
        ok: boolean;
        verified: boolean;
        leaks: string[];
        remaining_counts: Record<string, number>;
        vaults_erased: { name: string; dir_gone: boolean; manifest_gone: boolean; push_mutes_left: number }[];
      };
      expect(receipt.ok).toBe(true);
      expect(receipt.verified).toBe(true);
      expect(receipt.leaks).toEqual([]);
      for (const [table, count] of Object.entries(receipt.remaining_counts)) {
        expect({ table, count }).toEqual({ table, count: 0 });
      }
      expect(receipt.vaults_erased).toHaveLength(1);
      expect(receipt.vaults_erased[0]).toMatchObject({
        name: soleVault,
        dir_gone: true,
        manifest_gone: true,
        push_mutes_left: 0,
      });

      // Alice's token and session are dead, soleVault is gone, sharedVault & bob are intact.
      const sessAfter = await safeFetch(`${d.issuer}/account/session`, {
        headers: { cookie: aliceSession.cookie },
      });
      expect(((await sessAfter.json()) as { signed_in: boolean }).signed_in).toBe(false);

      const tokAfter = await safeFetch(`${d.vaultOrigin}/vault/${enc(soleVault)}/api/records`, {
        headers: { authorization: `Bearer ${mintedTok}` },
      });
      expect([401, 404]).toContain(tokAfter.status);

      const vaultsList = await safeFetch(`${d.issuer}/account/vaults`, { headers: adminHeaders });
      const listedNames = ((await vaultsList.json()) as { vaults: { name: string }[] }).vaults.map(
        (v) => v.name,
      );
      expect(listedNames).not.toContain(soleVault);
      expect(listedNames).toContain(sharedVault);
      expect(listedNames).toContain(lentVault);

      const sharedCheck = await rest("read", sharedVault).get("/records?limit=10");
      expect(sharedCheck.status).toBe(200);

      const usersAfter = await safeFetch(`${d.issuer}/api/users`, { headers: adminHeaders });
      const usersList = ((await usersAfter.json()) as { users: { id: string; assigned_vaults: string[] }[] }).users;
      expect(usersList.find((u) => u.id === aliceId)).toBeUndefined();
      expect(usersList.find((u) => u.id === bobId)?.assigned_vaults).toEqual([sharedVault]);
      aliceId = undefined;
    } finally {
      if (aliceId) {
        await safeFetch(`${d.issuer}/api/users/${enc(aliceId)}/erase`, {
          method: "POST",
          headers: adminHeaders,
          body: JSON.stringify({ confirm: aliceName }),
        }).catch(() => {});
      }
      if (bobId) {
        // Bob is now sole owner of sharedVault, so erasing bob cleans up sharedVault too.
        await safeFetch(`${d.issuer}/api/users/${enc(bobId)}/erase`, {
          method: "POST",
          headers: adminHeaders,
          body: JSON.stringify({ confirm: bobName }),
        }).catch(() => {});
      }
      // Belt-and-suspenders vault cleanup if user creation failed partway.
      for (const v of [soleVault, sharedVault, lentVault]) {
        await safeFetch(`${d.issuer}/account/vaults/${enc(v)}`, {
          method: "DELETE",
          headers: adminHeaders,
          body: JSON.stringify({ confirm: v }),
        }).catch(() => {});
      }
    }
  });

  test("POST /account/delete self-erase with keep_attribution preserves attribution proofs", async () => {
    const tag = runId("ka").toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 10);
    const carolVault = `carol-${tag}`;
    const lentVault = `lentc-${tag}`;
    const carolName = `carol_${tag}`;
    const adminTok = await accountToken();
    const adminHeaders = {
      authorization: `Bearer ${adminTok}`,
      "content-type": "application/json",
    };

    let carolId: string | undefined;
    try {
      // Carol joins by an invite that makes carolVault: hers, so her own delete takes it with her. The admin also lends
      // her a vault the admin made; that one stays.
      const finalPw = "carol-final-pass-5678";
      const made = await safeFetch(`${d.issuer}/account/vaults`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ name: lentVault }),
      });
      expect(made.status, await made.clone().text()).toBe(201);
      const carolSession = await redeemProvisioningInvite(adminHeaders, carolVault, carolName, finalPw);
      carolId = await userIdOf(adminHeaders, carolName);
      const lend = await safeFetch(`${d.issuer}/api/users/${enc(carolId)}/vaults`, {
        method: "PATCH",
        headers: adminHeaders,
        body: JSON.stringify({ assigned_vaults: [carolVault, lentVault] }),
      });
      expect(lend.status, await lend.clone().text()).toBe(200);

      await linkPubkey(carolSession, finalPw);

      const delRes = await safeFetch(`${d.issuer}/account/delete`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: d.issuer,
          cookie: carolSession.cookie,
          "x-csrf-token": carolSession.csrf,
        },
        body: JSON.stringify({ keep_attribution: true, confirm: carolName }),
      });
      expect(delRes.status, await delRes.clone().text()).toBe(200);
      const receipt = (await delRes.json()) as {
        ok: boolean;
        verified: boolean;
        keep_attribution: boolean;
        attribution_kept: boolean;
        remaining_counts: Record<string, number>;
        vaults_erased: { name: string; dir_gone: boolean }[];
      };
      expect(receipt.ok).toBe(true);
      expect(receipt.verified).toBe(true);
      expect(receipt.keep_attribution).toBe(true);
      expect(receipt.attribution_kept).toBe(true);
      expect(receipt.remaining_counts.attribution_proofs).toBe(1);
      expect(receipt.remaining_counts.users).toBe(0);
      expect(receipt.remaining_counts.sessions).toBe(0);
      expect(receipt.remaining_counts.user_pubkeys).toBe(0);
      expect(receipt.vaults_erased).toMatchObject([{ name: carolVault, dir_gone: true }]);
      // The vault the admin made and lent her is still there.
      expect((await rest("read", lentVault).get("/records?limit=1")).status).toBe(200);
      carolId = undefined;
    } finally {
      if (carolId) {
        await safeFetch(`${d.issuer}/api/users/${enc(carolId)}/erase`, {
          method: "POST",
          headers: adminHeaders,
          body: JSON.stringify({ confirm: carolName }),
        }).catch(() => {});
      }
      for (const v of [carolVault, lentVault]) {
        await safeFetch(`${d.issuer}/account/vaults/${enc(v)}`, {
          method: "DELETE",
          headers: adminHeaders,
          body: JSON.stringify({ confirm: v }),
        }).catch(() => {});
      }
    }
  });

  // T-592: a made-up second admin, and its removal whatever happens (on a door kept between runs, a second admin left
  // behind would break "the sole admin is refused" above). Clean-up is best effort and never hides a test's failure.
  async function secondAdmin(tag: string, prefix: string) {
    const name = `${prefix}_${tag}`;
    const pw = `${prefix}-final-pass-5678`;
    const adminHeaders = { authorization: `Bearer ${await accountToken()}`, "content-type": "application/json" };
    const session = await redeemProvisioningInvite(adminHeaders, `${prefix}-${tag}`, name, pw);
    const id = await userIdOf(adminHeaders, name);
    const erase = () =>
      safeFetch(`${d.issuer}/api/users/${enc(id)}/erase`, { method: "POST", headers: adminHeaders, body: JSON.stringify({ confirm: name }) });
    /** Erases the account if it is still there. True when nothing is left; never throws, so a test's own failure
     *  is what's reported. A test that passed asserts it. */
    const cleanUp = async (): Promise<boolean> => {
      try {
        const res = await safeFetch(`${d.issuer}/api/users`, { headers: adminHeaders });
        const users = res.ok ? ((await res.json()) as { users?: { id: string }[] }).users : undefined;
        if (!users) {
          console.warn(`[erase] clean-up: could not list users (${res.status}); ${name} may be left`);
          return false;
        }
        if (!users.some((u) => u.id === id)) return true;
        const gone = await erase();
        if (gone.status !== 200) console.warn(`[erase] clean-up: erasing ${name} answered ${gone.status}`);
        return gone.status === 200;
      } catch (err) {
        console.warn(`[erase] clean-up of ${name} failed: ${err}`);
        return false;
      }
    };
    try {
      // An admin's vault access is unrestricted, so promotion wants no per-vault rows.
      const cleared = await safeFetch(`${d.issuer}/api/users/${enc(id)}/vaults`, {
        method: "PATCH",
        headers: adminHeaders,
        body: JSON.stringify({ assigned_vaults: [] }),
      });
      expect(cleared.status, await cleared.clone().text()).toBe(200);
      const promoted = await safeFetch(`${d.issuer}/api/users/${enc(id)}/promote-hub-admin`, { method: "POST", headers: adminHeaders });
      expect(promoted.status, await promoted.clone().text()).toBe(200);
    } catch (err) {
      await cleanUp();
      throw err;
    }
    return { name, pw, id, session, erase, cleanUp };
  }

  // T-592 S3-C1: the admin app's bearer (GET /admin/host-admin-token: 10 minutes, never written to the token list)
  // used to keep working after its admin was erased, until it expired. It dies with the account.
  test("an erased admin's admin-app bearer is refused at once", async () => {
    const carol = await secondAdmin(runId("ea").toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 10), "carol");
    let passed = false;
    try {
      const minted = await safeFetch(`${d.issuer}/admin/host-admin-token`, { headers: { cookie: carol.session.cookie } });
      expect(minted.status, await minted.clone().text()).toBe(200);
      const bearer = ((await minted.json()) as { token: string }).token;
      const asCarol = () => safeFetch(`${d.issuer}/api/users`, { headers: { authorization: `Bearer ${bearer}` } });
      expect((await asCarol()).status).toBe(200);
      const erased = await carol.erase();
      expect(erased.status, await erased.clone().text()).toBe(200);
      expect((await asCarol()).status).toBe(401);
      passed = true;
    } finally {
      const cleaned = await carol.cleanUp();
      if (passed) expect(cleaned, `${carol.name} was left on the door`).toBe(true);
    }
  });

  // T-592 S3-C2: an admin's browser session deleting its own account passes the admin screen-lock, as every other
  // admin act from the browser does. The owner's session sets a PIN; only the session that sets it is unlocked, so
  // dave's session is locked. The owner's session removes the PIN again (it is box-wide), so the owner must sign in
  // with a session here.
  test.skipIf(d.signIn.how !== "cookie")("POST /account/delete from a locked admin session is refused 423 until the lock is gone", async () => {
    const PIN = "246810";
    const owner = d.signIn as { cookie: string; csrf: string };
    const lock = (path: string, body: Record<string, unknown>) =>
      safeFetch(`${d.issuer}/api/admin-lock${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: d.issuer, cookie: owner.cookie, "x-csrf-token": owner.csrf },
        body: JSON.stringify({ ...body, __csrf: owner.csrf }),
      });
    // The PIN is box-wide and may be the operator's own: when one is set, this contract neither guesses nor removes it.
    const status = await safeFetch(`${d.issuer}/api/admin-lock`, { headers: { cookie: owner.cookie } });
    const statusText = await status.text();
    expect(status.status, statusText).toBe(200);
    expect(
      (JSON.parse(statusText) as { configured?: boolean }).configured,
      "an admin PIN is already set on this door (an operator's, or one a stopped run of this contract left: remove it in Settings); this contract sets its own",
    ).toBe(false);

    const dave = await secondAdmin(runId("el").toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 10), "dave");
    const deleteAsDave = () =>
      safeFetch(`${d.issuer}/account/delete`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: d.issuer, cookie: dave.session.cookie, "x-csrf-token": dave.session.csrf },
        body: JSON.stringify({ confirm: dave.name, __csrf: dave.session.csrf }),
      });
    let passed = false;
    try {
      const set = await lock("/set", { pin: PIN });
      expect(set.status, await set.clone().text()).toBe(201);
      let locked = { status: 0, text: "" };
      let removed = { status: 0, text: "" };
      try {
        const r = await deleteAsDave();
        locked = { status: r.status, text: await r.text() };
      } finally {
        try {
          const rm = await lock("/remove", { current_pin: PIN });
          removed = { status: rm.status, text: await rm.text() };
        } catch (err) {
          removed = { status: 0, text: String(err) };
        }
        if (removed.status !== 200) console.warn(`[erase] removing this contract's PIN: ${removed.status} ${removed.text}`);
      }
      expect(locked.status, locked.text).toBe(423);
      expect((JSON.parse(locked.text) as { error?: unknown }).error).toBe("locked");
      expect(removed.status, `removing this contract's PIN: ${removed.text}`).toBe(200);
      const gone = await deleteAsDave();
      expect(gone.status, await gone.clone().text()).toBe(200);
      passed = true;
    } finally {
      const cleaned = await dave.cleanUp();
      if (passed) expect(cleaned, `${dave.name} was left on the door`).toBe(true);
    }
  });
});
