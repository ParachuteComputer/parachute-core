import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleAccountCapabilities, handleAccountDelete } from "../account-api.ts";
import { AdminAuthError, requireScope } from "../admin-auth.ts";
import { _resetUnlockStateForTest, recordUnlock, setPin } from "../admin-lock.ts";
import { HOST_ADMIN_SCOPE } from "../admin-vaults.ts";
import { handleEraseUser } from "../api-users.ts";
import { upsertChannelVault } from "../channel-vaults.ts";
import { registerClient } from "../clients.ts";
import { auth } from "../commands/auth.ts";
import { CSRF_COOKIE_NAME } from "../csrf.ts";
import {
  EraseAmbiguousTargetError,
  EraseGuardError,
  EraseInvalidVaultError,
  buildErasePlan,
  eraseUser,
  findErasureMarker,
  formatErasePlan,
  verifyUserErased,
} from "../erase-user.ts";
import { recordGrant } from "../grants.ts";
import { HUB_SCHEMA_VERSION, hubDbPath, openHubDb } from "../hub-db.ts";
import { issueInvite } from "../invites.ts";
import { recordTokenMint, signAccessToken, validateAccessToken } from "../jwt-sign.ts";
import { b64urlEncode, generateP256 } from "../push-crypto.ts";
import { currentPushKey, listMutes, registerDevice, setMute } from "../push-store.ts";
import { writeManifest } from "../services-manifest.ts";
import { SESSION_COOKIE_NAME, createSession } from "../sessions.ts";
import { rotateSigningKey } from "../signing-keys.ts";
import { createUser, deleteUser, getUserById, setHubRoleAdmin, setUserVaults } from "../users.ts";
import { setVaultCap } from "../vault-caps.ts";
/**
 * Tests for T-751 Step 6 (Box parity): resumable, verified person erasure.
 *
 * Covers:
 *   - `ensureErasures` does NOT bump HUB_SCHEMA_VERSION (stays 24)
 *   - Dry-run plan lists solely-owned vaults with disk sizes, shared vaults kept,
 *     all hub table counts, external locations note, shared vault content note,
 *     and backup snapshot hints — while modifying nothing
 *   - Full erase across all hub tables (users, sessions, active+revoked tokens,
 *     named keys, grants, grant_generations, auth_codes, user_vaults,
 *     vault_words, share_invites created/redeemed, invite email/username scrub,
 *     user_pubkeys, pubkey_challenges, push_devices, push_mutes, attribution_proofs)
 *     and solely-owned vault directory deletion via vault deletion cascade
 *   - Shared vault and second user remain completely intact (unless --also-vault)
 *   - `--keep-attribution` preserves attribution_proofs while clearing everything else
 *   - Crash/resume after each step (started, revoked, vaults_erased, hub_rows_erased)
 *     reaches verified zero leftovers and clears the `erasures` marker row
 *   - Plain `DELETE /api/users/:id` keeps its existing audit-row behavior
 *   - `POST /api/users/:id/erase` (admin API) & `POST /account/delete` (self-erase)
 *     including sole/first admin refusal (`"this is the box's only admin; remove the box instead"`),
 *     cookie+CSRF auth, shell/admin Bearer auth, non-admin also_vaults guard
 *   - CLI `parachute user erase` (`auth(["erase-user", ...])`): --dry-run,
 *     non-interactive default dry-run, interactive username confirm + mismatch abort,
 *     --yes, --json, --also-vault, --keep-attribution
 *   - Verification leak detection (`verifyUserErased`) catches leftover rows and
 *     leftover vault directories on disk
 */
import { getVaultOwner, recordVaultOwner } from "../vault-owners.ts";

const ISSUER = "https://hub.example.test";
const dirs: string[] = [];

afterEach(() => {
  while (dirs.length > 0) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

interface Fixture {
  homeDir: string;
  manifestPath: string;
  connectionsPath: string;
  backupDir: string;
  db: Database;
  vaultNames: Set<string>;
  runCommand: (
    cmd: readonly string[],
  ) => Promise<{ exitCode: number; stdout: string; stderr: string }>;
}

function makeFixture(): Fixture {
  const homeDir = mkdtempSync(join(tmpdir(), "parachute-erase-test-"));
  const backupDir = mkdtempSync(join(tmpdir(), "parachute-erase-backups-"));
  dirs.push(homeDir, backupDir);
  const manifestPath = join(homeDir, "services.json");
  const connectionsPath = join(homeDir, "connections.json");
  const db = openHubDb(hubDbPath(homeDir));
  rotateSigningKey(db);

  const vaultNames = new Set<string>();
  const syncManifest = () => {
    writeManifest(
      {
        services:
          vaultNames.size === 0
            ? []
            : [
                {
                  name: "parachute-vault",
                  version: "0.9.1",
                  port: 1940,
                  health: "/health",
                  paths: [...vaultNames].sort().map((n) => `/vault/${n}`),
                },
              ],
      },
      manifestPath,
    );
  };
  syncManifest();

  const runCommand = async (cmd: readonly string[]) => {
    // Emulate `parachute-vault remove <name> --yes`: remove vault dir & update services.json.
    if (cmd[0] === "parachute-vault" && cmd[1] === "remove" && typeof cmd[2] === "string") {
      const name = cmd[2];
      const vDir = join(homeDir, "vault", "data", name);
      if (existsSync(vDir)) rmSync(vDir, { recursive: true, force: true });
      vaultNames.delete(name);
      syncManifest();
      return { exitCode: 0, stdout: "", stderr: "" };
    }
    return { exitCode: 1, stdout: "", stderr: `unexpected command: ${cmd.join(" ")}` };
  };

  return { homeDir, manifestPath, connectionsPath, backupDir, db, vaultNames, runCommand };
}

function seedVaultOnDisk(
  f: Fixture,
  name: string,
  attachmentBytes = "hello-attachment-data",
): string {
  const vDir = join(f.homeDir, "vault", "data", name);
  mkdirSync(join(vDir, "assets"), { recursive: true });
  writeFileSync(join(vDir, "vault.yaml"), `name: ${name}\n`);
  writeFileSync(join(vDir, "vault.db"), "fake-sqlite-bytes");
  writeFileSync(join(vDir, "assets", "photo.bin"), attachmentBytes);
  f.vaultNames.add(name);
  writeManifest(
    {
      services: [
        {
          name: "parachute-vault",
          version: "0.9.1",
          port: 1940,
          health: "/health",
          paths: [...f.vaultNames].sort().map((n) => `/vault/${n}`),
        },
      ],
    },
    f.manifestPath,
  );
  return vDir;
}

async function seedFullUserArtifacts(f: Fixture) {
  const { db } = f;
  const admin = await createUser(db, "owner", "owner-passphrase-1234", {
    passwordChanged: true,
    email: "owner@example.test",
  });
  seedVaultOnDisk(f, "alice-personal", "a".repeat(2048));
  seedVaultOnDisk(f, "team-shared", "b".repeat(1024));

  const alice = await createUser(db, "alice", "alice-passphrase-1234", {
    allowMulti: true,
    passwordChanged: true,
    email: "alice@example.test",
    assignedVaults: ["alice-personal", "team-shared"],
  });
  const bob = await createUser(db, "bob", "bob-passphrase-1234", {
    allowMulti: true,
    passwordChanged: true,
    email: "bob@example.test",
    assignedVaults: ["team-shared"],
  });
  // Alice made both her vaults (vault_owners); she shares team-shared with bob.
  recordVaultOwner(db, "alice-personal", alice.id);
  recordVaultOwner(db, "team-shared", alice.id);

  // Session
  createSession(db, { userId: alice.id });
  createSession(db, { userId: bob.id });

  // Active token + named key + revoked token
  const activeJti = "jti-alice-active";
  const revokedJti = "jti-alice-revoked";
  const bobJti = "jti-bob-active";
  recordTokenMint(db, {
    jti: activeJti,
    userId: alice.id,
    subject: alice.id,
    clientId: "parachute-app-key",
    scopes: ["vault:alice-personal:read", "vault:alice-personal:write"],
    expiresAt: "2099-01-01T00:00:00.000Z",
    createdVia: "app_key",
    keyName: "alice-laptop",
  });
  recordTokenMint(db, {
    jti: revokedJti,
    userId: alice.id,
    subject: alice.id,
    clientId: "parachute-account",
    scopes: ["vault:team-shared:read"],
    expiresAt: "2099-01-01T00:00:00.000Z",
    createdVia: "cli_mint",
    keyName: "alice-old-key",
  });
  db.prepare("UPDATE tokens SET revoked_at = ? WHERE jti = ?").run(
    "2026-12-01T00:00:00.000Z",
    revokedJti,
  );
  recordTokenMint(db, {
    jti: bobJti,
    userId: bob.id,
    subject: bob.id,
    clientId: "parachute-app-key",
    scopes: ["vault:team-shared:read"],
    expiresAt: "2099-01-01T00:00:00.000Z",
    createdVia: "app_key",
    keyName: "bob-laptop",
  });

  // Connected OAuth client + grant + grant_generations + auth_codes
  const client = registerClient(db, {
    clientName: "Alice App",
    redirectUris: ["https://app.example.test/cb"],
  }).client;
  recordGrant(db, alice.id, client.clientId, [
    "vault:alice-personal:read",
    "vault:team-shared:read",
  ]);
  recordGrant(db, bob.id, client.clientId, ["vault:team-shared:read"]);
  db.prepare("INSERT INTO grant_generations (user_id, client_id, generation) VALUES (?, ?, ?)").run(
    alice.id,
    client.clientId,
    2,
  );
  db.prepare("INSERT INTO grant_generations (user_id, client_id, generation) VALUES (?, ?, ?)").run(
    bob.id,
    client.clientId,
    1,
  );
  db.prepare(
    `INSERT INTO auth_codes (code, client_id, user_id, redirect_uri, scopes, code_challenge, code_challenge_method, expires_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 'S256', '2099-01-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')`,
  ).run(
    "code-alice-1",
    client.clientId,
    alice.id,
    "https://app.example.test/cb",
    "vault:alice-personal:read",
    "chal",
  );

  // vault_words
  db.prepare(
    "INSERT INTO vault_words (user_id, vault_name, label, main, updated_at) VALUES (?, ?, ?, ?, ?)",
  ).run(alice.id, "alice-personal", "my personal notes", 1, "2026-12-01T00:00:00.000Z");
  db.prepare(
    "INSERT INTO vault_words (user_id, vault_name, label, main, updated_at) VALUES (?, ?, ?, ?, ?)",
  ).run(alice.id, "team-shared", "team wiki", 0, "2026-12-01T00:00:00.000Z");
  db.prepare(
    "INSERT INTO vault_words (user_id, vault_name, label, main, updated_at) VALUES (?, ?, ?, ?, ?)",
  ).run(bob.id, "team-shared", "bob team wiki", 1, "2026-12-01T00:00:00.000Z");

  // share_invites (one created by alice, one redeemed by alice, one belonging to bob)
  db.prepare(
    `INSERT INTO share_invites (id, vault_name, invitee_name, created_by, expires_at, used_at, redeemed_user_id, created_at)
     VALUES (?, ?, ?, ?, '2099-01-01T00:00:00.000Z', NULL, NULL, '2026-12-01T00:00:00.000Z')`,
  ).run("si-alice-created", "team-shared", "Charlie", alice.id);
  db.prepare(
    `INSERT INTO share_invites (id, vault_name, invitee_name, created_by, expires_at, used_at, redeemed_user_id, created_at)
     VALUES (?, ?, ?, ?, '2099-01-01T00:00:00.000Z', '2026-12-02T00:00:00.000Z', ?, '2026-12-01T00:00:00.000Z')`,
  ).run("si-alice-redeemed", "team-shared", "Alice", admin.id, alice.id);
  db.prepare(
    `INSERT INTO share_invites (id, vault_name, invitee_name, created_by, expires_at, used_at, redeemed_user_id, created_at)
     VALUES (?, ?, ?, ?, '2099-01-01T00:00:00.000Z', NULL, NULL, '2026-12-01T00:00:00.000Z')`,
  ).run("si-bob-created", "team-shared", "Dave", bob.id);

  // invites (redeemed by alice, with email + username)
  const inv = issueInvite(db, {
    createdBy: admin.id,
    vaultName: "alice-personal",
    username: "alice",
  });
  db.prepare(
    "UPDATE invites SET used_at = '2026-12-01T00:00:00.000Z', used_count = 1, redeemed_user_id = ?, email = ? WHERE token = ?",
  ).run(alice.id, "alice@example.test", inv.invite.tokenHash);

  // vault_caps + channel_vaults on alice-personal
  setVaultCap(db, "alice-personal", 1024 * 1024);
  upsertChannelVault(db, {
    relayHost: "relay.example.test",
    channelId: "ch-alice",
    vault: "alice-personal",
  });

  // Push device + push mutes
  const pushKey = await currentPushKey(db);
  const kp = await generateP256();
  const reg = registerDevice(db, alice.id, {
    endpoint: "https://push.example.test/sub/alice-1",
    p256dh: b64urlEncode(kp.publicKey),
    auth: b64urlEncode(crypto.getRandomValues(new Uint8Array(16))),
    key_id: pushKey.keyId,
    platform: "web",
    label: "Alice Browser",
    visible_only: true,
    detail: "preview",
    client_id: "parachute-account",
  });
  expect(reg.ok).toBe(true);
  setMute(db, alice.id, "alice-personal", "");
  setMute(db, alice.id, "team-shared", "app:noisy");
  setMute(db, bob.id, "alice-personal", ""); // also tests vault cascade removing other users' mutes for deleted vault!
  setMute(db, bob.id, "team-shared", "");

  // Nostr pubkey + challenge + attribution_proofs
  const alicePubkey = "a".repeat(64);
  db.prepare(
    `INSERT INTO user_pubkeys (pubkey, user_id, label, proof_event, proof_event_id, linked_at, last_verified_at)
     VALUES (?, ?, 'laptop', '{}', 'ev-1', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')`,
  ).run(alicePubkey, alice.id);
  db.prepare(
    `INSERT INTO pubkey_challenges (challenge_hash, user_id, expires_at, created_at)
     VALUES (?, ?, '2099-01-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')`,
  ).run("chal-hash-1", alice.id);
  db.prepare(
    `INSERT INTO attribution_proofs (subject, pubkey, label, proof_event, proof_event_id, linked_at, last_verified_at)
     VALUES (?, ?, 'laptop', '{}', 'ev-1', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')`,
  ).run(alice.id, alicePubkey);

  // Pre-erase backup snapshot
  mkdirSync(join(f.backupDir, "snapshots", "2026-12-10T03-00-00.000Z"), { recursive: true });

  return { admin, alice, bob, client, inviteHash: inv.invite.tokenHash };
}

describe("T-751 Step 6: box person erasure", () => {
  test("ensureErasures does not bump HUB_SCHEMA_VERSION", () => {
    expect(HUB_SCHEMA_VERSION).toBe(24);
    const f = makeFixture();
    try {
      const table = f.db
        .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'erasures'")
        .get();
      expect(table).toBeTruthy();
      const top = f.db
        .query<{ v: number }, []>("SELECT MAX(version) AS v FROM schema_version")
        .get();
      expect(top?.v).toBe(24);
    } finally {
      f.db.close();
    }
  });

  test("dry-run plan lists solely-owned vaults with sizes, shared vaults kept, all counts, and modifies nothing", async () => {
    const f = makeFixture();
    try {
      const { alice } = await seedFullUserArtifacts(f);
      const plan = buildErasePlan(alice.username, {
        db: f.db,
        issuer: ISSUER,
        configDir: f.homeDir,
        manifestPath: f.manifestPath,
        connectionsStorePath: f.connectionsPath,
        backupDir: f.backupDir,
        runCommand: f.runCommand,
      });

      expect(plan.dry_run).toBe(true);
      expect(plan.user.username).toBe("alice");
      expect(plan.vaults_to_erase).toHaveLength(1);
      expect(plan.vaults_to_erase[0]?.name).toBe("alice-personal");
      expect(plan.vaults_to_erase[0]?.reason).toBe("sole_owner");
      expect(plan.vaults_to_erase[0]?.exists_on_disk).toBe(true);
      expect(plan.vaults_to_erase[0]!.size_bytes).toBeGreaterThan(2048);

      expect(plan.shared_vaults_kept).toEqual([
        { name: "team-shared", other_members: 1, role: "write", kept_because: "shared" },
      ]);
      expect(plan.counts.sessions).toBe(1);
      expect(plan.counts.tokens).toBe(2);
      expect(plan.counts.keys).toBe(2);
      expect(plan.counts.grants).toBe(1);
      expect(plan.counts.grant_generations).toBe(1);
      expect(plan.counts.auth_codes).toBe(1);
      expect(plan.counts.user_vaults).toBe(2);
      expect(plan.counts.vault_words).toBe(2);
      expect(plan.counts.share_invites).toBe(2);
      expect(plan.counts.invites).toBe(1);
      expect(plan.counts.user_pubkeys).toBe(1);
      expect(plan.counts.pubkey_challenges).toBe(1);
      expect(plan.counts.push_devices).toBe(1);
      expect(plan.counts.push_mutes).toBe(2);
      expect(plan.counts.attribution_proofs).toBe(1);
      expect(plan.counts.vault_owners).toBe(2);
      expect(plan.shared_vault_content_note).toMatch(/other people's vaults/i);
      expect(plan.external_locations_note.join("\n")).toContain("ASSETS_DIR");
      expect(plan.backups?.snapshots).toEqual(["2026-12-10T03-00-00.000Z"]);

      // Nothing modified: user, vault dir, and no erasures marker row.
      expect(getUserById(f.db, alice.id)).not.toBeNull();
      expect(existsSync(join(f.homeDir, "vault", "data", "alice-personal"))).toBe(true);
      expect(findErasureMarker(f.db, alice.id)).toBeNull();
    } finally {
      f.db.close();
    }
  });

  test("full erase reaches zero leftovers, deletes solely-owned vault, preserves shared vault and second user", async () => {
    const f = makeFixture();
    try {
      const { alice, bob, inviteHash } = await seedFullUserArtifacts(f);
      const receipt = await eraseUser(alice.id, {
        db: f.db,
        issuer: ISSUER,
        configDir: f.homeDir,
        manifestPath: f.manifestPath,
        connectionsStorePath: f.connectionsPath,
        backupDir: f.backupDir,
        runCommand: f.runCommand,
      });

      expect(receipt.verified).toBe(true);
      expect(receipt.leaks).toEqual([]);
      expect(receipt.keep_attribution).toBe(false);
      expect(receipt.attribution_kept).toBe(false);

      // Every single hub table count must be 0.
      for (const [table, count] of Object.entries(receipt.remaining_counts)) {
        expect({ table, count }).toEqual({ table, count: 0 });
      }
      // vault_owners is counted, and the shared vault she made stays, now unowned.
      expect(receipt.remaining_counts.vault_owners).toBe(0);
      expect(getVaultOwner(f.db, "team-shared")).toBeNull();

      // Solely-owned vault is gone from disk and manifest; its push_mutes (including bob's) are gone.
      expect(receipt.vaults_erased).toHaveLength(1);
      expect(receipt.vaults_erased[0]).toMatchObject({
        name: "alice-personal",
        dir_gone: true,
        manifest_gone: true,
        push_mutes_left: 0,
        vault_caps_left: 0,
        channel_vaults_left: 0,
        user_vaults_left: 0,
        vault_words_left: 0,
        share_invites_left: 0,
      });
      expect(receipt.vaults_erased[0]?.cascade?.vault_removed).toBe(true);
      expect(receipt.vaults_erased[0]?.cascade?.push_mutes_removed).toBe(2);
      expect(existsSync(join(f.homeDir, "vault", "data", "alice-personal"))).toBe(false);

      // Invite row survived (historical link) with email/username/redeemed_user_id scrubbed.
      const invRow = f.db
        .query<
          { email: string | null; username: string | null; redeemed_user_id: string | null },
          [string]
        >("SELECT email, username, redeemed_user_id FROM invites WHERE token = ?")
        .get(inviteHash);
      expect(invRow).toEqual({ email: null, username: null, redeemed_user_id: null });

      // Erasures marker removed after verification passed.
      expect(findErasureMarker(f.db, alice.id)).toBeNull();

      // Shared vault and bob remain intact; backup snapshot was listed but NOT modified.
      expect(existsSync(join(f.homeDir, "vault", "data", "team-shared"))).toBe(true);
      expect(getUserById(f.db, bob.id)?.assignedVaults).toEqual(["team-shared"]);
      expect(listMutes(f.db, bob.id).map((m) => m.vault)).toEqual(["team-shared"]);
      expect(
        f.db
          .query<{ c: number }, [string]>("SELECT COUNT(*) AS c FROM keys WHERE owner = ?")
          .get(bob.id)?.c,
      ).toBe(1);
      expect(receipt.backups?.snapshots).toEqual(["2026-12-10T03-00-00.000Z"]);
      expect(existsSync(join(f.backupDir, "snapshots", "2026-12-10T03-00-00.000Z"))).toBe(true);
    } finally {
      f.db.close();
    }
  });

  test("--keep-attribution preserves attribution_proofs while erasing everything else", async () => {
    const f = makeFixture();
    try {
      const { alice } = await seedFullUserArtifacts(f);
      const receipt = await eraseUser(
        alice.id,
        {
          db: f.db,
          issuer: ISSUER,
          configDir: f.homeDir,
          manifestPath: f.manifestPath,
          connectionsStorePath: f.connectionsPath,
          backupDir: f.backupDir,
          runCommand: f.runCommand,
        },
        { keepAttribution: true },
      );

      expect(receipt.verified).toBe(true);
      expect(receipt.keep_attribution).toBe(true);
      expect(receipt.attribution_kept).toBe(true);
      expect(receipt.remaining_counts.attribution_proofs).toBe(1);
      expect(receipt.remaining_counts.users).toBe(0);
      expect(receipt.remaining_counts.tokens).toBe(0);
      expect(receipt.remaining_counts.keys).toBe(0);
      expect(receipt.remaining_counts.push_devices).toBe(0);
      expect(receipt.remaining_counts.push_mutes).toBe(0);
      expect(findErasureMarker(f.db, alice.id)).toBeNull();
    } finally {
      f.db.close();
    }
  });

  test("--also-vault erases an explicitly named shared vault too", async () => {
    const f = makeFixture();
    try {
      const { alice, bob } = await seedFullUserArtifacts(f);
      const receipt = await eraseUser(
        alice.id,
        {
          db: f.db,
          issuer: ISSUER,
          configDir: f.homeDir,
          manifestPath: f.manifestPath,
          connectionsStorePath: f.connectionsPath,
          backupDir: f.backupDir,
          runCommand: f.runCommand,
        },
        { alsoVaults: ["team-shared"] },
      );

      expect(receipt.verified).toBe(true);
      expect(receipt.vaults_erased.map((v) => v.name).sort()).toEqual([
        "alice-personal",
        "team-shared",
      ]);
      expect(existsSync(join(f.homeDir, "vault", "data", "team-shared"))).toBe(false);
      // Bob's user row remains, with team-shared assignment removed by vault cascade.
      expect(getUserById(f.db, bob.id)?.assignedVaults).toEqual([]);
    } finally {
      f.db.close();
    }
  });

  test("--also-vault refuses a name that is not one path segment, deleting nothing", async () => {
    const f = makeFixture();
    try {
      const { alice } = await seedFullUserArtifacts(f);
      const deps = {
        db: f.db,
        issuer: ISSUER,
        configDir: f.homeDir,
        manifestPath: f.manifestPath,
        connectionsStorePath: f.connectionsPath,
        backupDir: f.backupDir,
        runCommand: f.runCommand,
      };
      for (const bad of ["..", "../..", "a/b"]) {
        expect(() => buildErasePlan(alice.id, deps, { alsoVaults: [bad] })).toThrow(
          EraseInvalidVaultError,
        );
        await expect(eraseUser(alice.id, deps, { alsoVaults: [bad] })).rejects.toThrow(
          EraseInvalidVaultError,
        );
      }
      // `..` resolves to <home>/vault, which exists: nothing under it may have been touched.
      expect(existsSync(join(f.homeDir, "vault", "data", "team-shared"))).toBe(true);
      expect(existsSync(join(f.homeDir, "vault", "data", "alice-personal"))).toBe(true);
      expect(getUserById(f.db, alice.id)).not.toBeNull();
    } finally {
      f.db.close();
    }
  });

  test("an erased person's unexpired token stays refused (its row is kept as an anonymous tombstone)", async () => {
    const f = makeFixture();
    try {
      const { alice } = await seedFullUserArtifacts(f);
      const signed = await signAccessToken(f.db, {
        sub: alice.id,
        scopes: ["vault:team-shared:read"],
        audience: "vault.team-shared",
        clientId: "parachute-app-key",
        issuer: ISSUER,
        ttlSeconds: 3600,
      });
      recordTokenMint(f.db, {
        jti: signed.jti,
        userId: alice.id,
        subject: alice.id,
        clientId: "parachute-app-key",
        scopes: ["vault:team-shared:read"],
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        createdVia: "app_key",
        keyName: "alice-phone",
      });
      await validateAccessToken(f.db, signed.token, [ISSUER]);

      const receipt = await eraseUser(alice.id, {
        db: f.db,
        issuer: ISSUER,
        configDir: f.homeDir,
        manifestPath: f.manifestPath,
        connectionsStorePath: f.connectionsPath,
        backupDir: f.backupDir,
        runCommand: f.runCommand,
      });
      expect(receipt.verified).toBe(true);
      expect(receipt.remaining_counts.tokens).toBe(0);
      await expect(validateAccessToken(f.db, signed.token, [ISSUER])).rejects.toThrow(/revoked/);
      // Nothing on the kept row names the person.
      const row = f.db
        .query<Record<string, unknown>, [string]>("SELECT * FROM tokens WHERE jti = ?")
        .get(signed.jti);
      expect(row?.user_id).toBeNull();
      expect(row?.subject).toBe("erased");
      expect(row?.revoked_at).not.toBeNull();
    } finally {
      f.db.close();
    }
  });

  test("a reused username doesn't silently erase the new account; the old erase resumes by id", async () => {
    const f = makeFixture();
    try {
      const { alice } = await seedFullUserArtifacts(f);
      const deps = {
        db: f.db,
        issuer: ISSUER,
        configDir: f.homeDir,
        manifestPath: f.manifestPath,
        connectionsStorePath: f.connectionsPath,
        backupDir: f.backupDir,
        runCommand: f.runCommand,
      };
      await expect(
        eraseUser("alice", {
          ...deps,
          onStepComplete: (step) => {
            if (step === "hub_rows_erased") throw new Error("simulated crash");
          },
        }),
      ).rejects.toThrow("simulated crash");
      const newAlice = await createUser(f.db, "alice", "new-alice-passphrase-1234", {
        allowMulti: true,
      });

      await expect(eraseUser("alice", deps)).rejects.toThrow(EraseAmbiguousTargetError);
      expect(getUserById(f.db, newAlice.id)).not.toBeNull();

      const receipt = await eraseUser(alice.id, deps);
      expect(receipt.verified).toBe(true);
      expect(findErasureMarker(f.db, alice.id)).toBeNull();
      expect(getUserById(f.db, newAlice.id)).not.toBeNull();
    } finally {
      f.db.close();
    }
  });

  test("an unowned vault (no vault_owners row) is never erased on its own; an admin's --also-vault still can", async () => {
    const f = makeFixture();
    try {
      const { alice } = await seedFullUserArtifacts(f);
      // Made before owners were recorded: alice is its only member, with the owning role, but nothing says she made it.
      f.db.prepare("DELETE FROM vault_owners WHERE vault_name = 'alice-personal'").run();
      const deps = {
        db: f.db,
        issuer: ISSUER,
        configDir: f.homeDir,
        manifestPath: f.manifestPath,
        connectionsStorePath: f.connectionsPath,
        backupDir: f.backupDir,
        runCommand: f.runCommand,
      };
      const plan = buildErasePlan(alice.id, deps);
      expect(plan.vaults_to_erase).toEqual([]);
      expect(plan.shared_vaults_kept).toContainEqual({
        name: "alice-personal",
        other_members: 0,
        role: "write",
        kept_because: "unowned",
      });
      expect(formatErasePlan(plan)).toContain("alice-personal (unowned");

      // The person erasing themselves: kept, and naming it is refused (it isn't theirs).
      const bearer = (
        await signAccessToken(f.db, {
          sub: alice.id,
          scopes: ["account:self:admin"],
          audience: "account",
          clientId: "parachute-account",
          issuer: ISSUER,
        })
      ).token;
      const del = (body: Record<string, unknown>) =>
        handleAccountDelete(
          new Request(`${ISSUER}/account/delete`, {
            method: "POST",
            headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
            body: JSON.stringify(body),
          }),
          { ...deps, knownIssuers: [ISSUER] },
        );
      expect((await del({ confirm: "alice", also_vaults: ["alice-personal"] })).status).toBe(403);
      const res = await del({ confirm: "alice" });
      expect(res.status).toBe(200);
      expect(((await res.json()) as { verified: boolean }).verified).toBe(true);
      expect(existsSync(join(f.homeDir, "vault", "data", "alice-personal"))).toBe(true);
      expect(f.vaultNames.has("alice-personal")).toBe(true);
    } finally {
      f.db.close();
    }
  });

  test("an admin chooses an unowned vault deliberately with --also-vault", async () => {
    const f = makeFixture();
    try {
      const { alice } = await seedFullUserArtifacts(f);
      f.db.prepare("DELETE FROM vault_owners WHERE vault_name = 'alice-personal'").run();
      const receipt = await eraseUser(
        alice.id,
        {
          db: f.db,
          issuer: ISSUER,
          configDir: f.homeDir,
          manifestPath: f.manifestPath,
          connectionsStorePath: f.connectionsPath,
          backupDir: f.backupDir,
          runCommand: f.runCommand,
        },
        { alsoVaults: ["alice-personal"] },
      );
      expect(receipt.verified).toBe(true);
      expect(receipt.vaults_erased.map((v) => v.name)).toEqual(["alice-personal"]);
      expect(existsSync(join(f.homeDir, "vault", "data", "alice-personal"))).toBe(false);
    } finally {
      f.db.close();
    }
  });

  test("an admin-made vault lent to the person (role write, only member) is kept, on erase and on self-delete", async () => {
    for (const via of ["erase", "account_delete"] as const) {
      const f = makeFixture();
      try {
        const { admin, alice } = await seedFullUserArtifacts(f);
        seedVaultOnDisk(f, "family", "c".repeat(512));
        recordVaultOwner(f.db, "family", admin.id);
        f.db
          .prepare(
            "INSERT INTO user_vaults (user_id, vault_name, role, created_at) VALUES (?, 'family', 'write', '2026-12-01T00:00:00.000Z')",
          )
          .run(alice.id);
        const deps = {
          db: f.db,
          issuer: ISSUER,
          configDir: f.homeDir,
          manifestPath: f.manifestPath,
          connectionsStorePath: f.connectionsPath,
          backupDir: f.backupDir,
          runCommand: f.runCommand,
        };
        expect(buildErasePlan(alice.id, deps).shared_vaults_kept).toContainEqual({
          name: "family",
          other_members: 0,
          role: "write",
          kept_because: "owned_by_other",
        });
        if (via === "erase") {
          expect((await eraseUser(alice.id, deps)).verified).toBe(true);
        } else {
          const bearer = (
            await signAccessToken(f.db, {
              sub: alice.id,
              scopes: ["account:self:admin"],
              audience: "account",
              clientId: "parachute-account",
              issuer: ISSUER,
            })
          ).token;
          const res = await handleAccountDelete(
            new Request(`${ISSUER}/account/delete`, {
              method: "POST",
              headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
              body: JSON.stringify({ confirm: "alice" }),
            }),
            { ...deps, knownIssuers: [ISSUER] },
          );
          expect(res.status).toBe(200);
        }
        expect(existsSync(join(f.homeDir, "vault", "data", "family"))).toBe(true);
        expect(getVaultOwner(f.db, "family")).toBe(admin.id);
        // alice-personal (hers, nobody else in it) did go; team-shared (hers, shared) stays, now unowned.
        expect(existsSync(join(f.homeDir, "vault", "data", "alice-personal"))).toBe(false);
        expect(getVaultOwner(f.db, "team-shared")).toBeNull();
      } finally {
        f.db.close();
      }
    }
  });

  test("a resume without --keep-attribution keeps what the first run chose to keep", async () => {
    const f = makeFixture();
    try {
      const { alice } = await seedFullUserArtifacts(f);
      const deps = {
        db: f.db,
        issuer: ISSUER,
        configDir: f.homeDir,
        manifestPath: f.manifestPath,
        connectionsStorePath: f.connectionsPath,
        backupDir: f.backupDir,
        runCommand: f.runCommand,
      };
      await expect(
        eraseUser(
          alice.username,
          {
            ...deps,
            onStepComplete: (step) => {
              if (step === "vaults_erased") throw new Error("simulated crash");
            },
          },
          { keepAttribution: true },
        ),
      ).rejects.toThrow("simulated crash");

      // The re-run passes keepAttribution: false, as every caller does when the flag is absent.
      const receipt = await eraseUser(alice.username, deps, { keepAttribution: false });
      expect(receipt.verified).toBe(true);
      expect(receipt.keep_attribution).toBe(true);
      expect(receipt.remaining_counts.attribution_proofs).toBe(1);
    } finally {
      f.db.close();
    }
  });

  test("crash and resume after each step completes cleanly with zero leftovers", async () => {
    for (const failAt of ["started", "revoked", "vaults_erased", "hub_rows_erased"] as const) {
      const f = makeFixture();
      try {
        const { alice } = await seedFullUserArtifacts(f);
        const deps = {
          db: f.db,
          issuer: ISSUER,
          configDir: f.homeDir,
          manifestPath: f.manifestPath,
          connectionsStorePath: f.connectionsPath,
          backupDir: f.backupDir,
          runCommand: f.runCommand,
        };

        // First run: crash immediately after `failAt`.
        await expect(
          eraseUser(alice.username, {
            ...deps,
            onStepComplete: (step) => {
              if (step === failAt) throw new Error(`simulated crash after ${step}`);
            },
          }),
        ).rejects.toThrow(`simulated crash after ${failAt}`);

        // Marker row must exist at `failAt`.
        const marker = findErasureMarker(f.db, alice.id);
        expect(marker?.step).toBe(failAt);

        // Resume by username (even when failAt === "hub_rows_erased" and `users` row is already gone!).
        const receipt = await eraseUser(alice.username, deps);
        expect(receipt.verified).toBe(true);
        expect(receipt.resumed_from_step).toBe(failAt);
        expect(receipt.leaks).toEqual([]);
        for (const [table, count] of Object.entries(receipt.remaining_counts)) {
          expect({ failAt, table, count }).toEqual({ failAt, table, count: 0 });
        }
        expect(existsSync(join(f.homeDir, "vault", "data", "alice-personal"))).toBe(false);
        expect(findErasureMarker(f.db, alice.id)).toBeNull();
      } finally {
        f.db.close();
      }
    }
  }, 30_000);

  test("verification catches leaks (e.g. a leftover key row or vault directory)", async () => {
    const f = makeFixture();
    try {
      const { alice } = await seedFullUserArtifacts(f);
      // Erase completely first.
      const clean = await eraseUser(alice.id, {
        db: f.db,
        issuer: ISSUER,
        configDir: f.homeDir,
        manifestPath: f.manifestPath,
        connectionsStorePath: f.connectionsPath,
        runCommand: f.runCommand,
      });
      expect(clean.verified).toBe(true);

      // Inject a leaked token + key row owned by alice and verify `verifyUserErased` fails red.
      recordTokenMint(f.db, {
        jti: "jti-leaked-key",
        subject: alice.id,
        clientId: "parachute-app-key",
        scopes: ["vault:alice-personal:read"],
        expiresAt: "2099-01-01T00:00:00.000Z",
        createdVia: "app_key",
        keyName: "leaked-key",
      });
      f.db.prepare("UPDATE keys SET owner = ? WHERE name = 'leaked-key'").run(alice.id);

      const leaky = verifyUserErased(f.db, {
        userId: alice.id,
        username: alice.username,
        email: alice.email,
        erasedVaults: ["alice-personal"],
        keepAttribution: false,
        configDir: f.homeDir,
        manifestPath: f.manifestPath,
      });
      expect(leaky.verified).toBe(false);
      expect(leaky.remaining_counts.keys).toBe(1);
      expect(leaky.remaining_counts.tokens).toBe(1);
      expect(leaky.leaks.some((l) => l.startsWith("keys:"))).toBe(true);
    } finally {
      f.db.close();
    }
  });

  test("plain deleteUser (without erase:true) keeps existing audit-row behavior", async () => {
    const f = makeFixture();
    try {
      const { alice } = await seedFullUserArtifacts(f);
      expect(deleteUser(f.db, alice.id)).toBe(true);
      expect(getUserById(f.db, alice.id)).toBeNull();
      // Revoked tokens retained with subject backfilled and user_id NULL.
      const retained = f.db
        .query<{ c: number }, []>(
          "SELECT COUNT(*) AS c FROM tokens WHERE user_id IS NULL AND revoked_at IS NOT NULL",
        )
        .get();
      expect(retained?.c).toBeGreaterThanOrEqual(2);
      // Vault directory untouched.
      expect(existsSync(join(f.homeDir, "vault", "data", "alice-personal"))).toBe(true);
    } finally {
      f.db.close();
    }
  });

  test("guards refuse erasing sole/first admin", async () => {
    const f = makeFixture();
    try {
      const { admin } = await seedFullUserArtifacts(f);
      await expect(
        eraseUser(admin.id, {
          db: f.db,
          issuer: ISSUER,
          configDir: f.homeDir,
          manifestPath: f.manifestPath,
          connectionsStorePath: f.connectionsPath,
          runCommand: f.runCommand,
        }),
      ).rejects.toThrow(EraseGuardError);
    } finally {
      f.db.close();
    }
  });

  test("HTTP POST /api/users/:id/erase supports dry_run, execute, and admin guard", async () => {
    const f = makeFixture();
    try {
      const { admin, alice } = await seedFullUserArtifacts(f);
      const adminBearer = (
        await signAccessToken(f.db, {
          sub: admin.id,
          scopes: [HOST_ADMIN_SCOPE],
          audience: "hub",
          clientId: "parachute-hub-spa",
          issuer: ISSUER,
        })
      ).token;
      const deps = {
        db: f.db,
        issuer: ISSUER,
        configDir: f.homeDir,
        manifestPath: f.manifestPath,
        connectionsStorePath: f.connectionsPath,
        backupDir: f.backupDir,
        runCommand: f.runCommand,
      };

      // Sole admin refused with 403.
      const refused = await handleEraseUser(
        new Request(`${ISSUER}/api/users/${admin.id}/erase`, {
          method: "POST",
          headers: { authorization: `Bearer ${adminBearer}`, "content-type": "application/json" },
          body: JSON.stringify({}),
        }),
        admin.id,
        deps,
      );
      expect(refused.status).toBe(403);
      const refusedBody = (await refused.json()) as { error: string; error_description: string };
      expect(refusedBody.error_description).toContain(
        "this is the box's only admin; remove the box instead",
      );

      // Dry-run returns plan without mutating.
      const dryRes = await handleEraseUser(
        new Request(`${ISSUER}/api/users/${alice.id}/erase`, {
          method: "POST",
          headers: { authorization: `Bearer ${adminBearer}`, "content-type": "application/json" },
          body: JSON.stringify({ dry_run: true }),
        }),
        alice.id,
        deps,
      );
      expect(dryRes.status).toBe(200);
      const dryBody = (await dryRes.json()) as {
        ok: boolean;
        dry_run: boolean;
        vaults_to_erase: unknown[];
      };
      expect(dryBody.ok).toBe(true);
      expect(dryBody.dry_run).toBe(true);
      expect(dryBody.vaults_to_erase).toHaveLength(1);
      expect(getUserById(f.db, alice.id)).not.toBeNull();

      // Without the retyped username nothing is erased.
      const noConfirm = await handleEraseUser(
        new Request(`${ISSUER}/api/users/${alice.id}/erase`, {
          method: "POST",
          headers: { authorization: `Bearer ${adminBearer}`, "content-type": "application/json" },
          body: JSON.stringify({}),
        }),
        alice.id,
        deps,
      );
      expect(noConfirm.status).toBe(400);
      expect(((await noConfirm.json()) as { error: string }).error).toBe("confirm_mismatch");
      expect(getUserById(f.db, alice.id)).not.toBeNull();
      expect(findErasureMarker(f.db, alice.id)).toBeNull();

      // Execute returns verified receipt.
      const execRes = await handleEraseUser(
        new Request(`${ISSUER}/api/users/${alice.id}/erase`, {
          method: "POST",
          headers: { authorization: `Bearer ${adminBearer}`, "content-type": "application/json" },
          body: JSON.stringify({ confirm: alice.username }),
        }),
        alice.id,
        deps,
      );
      expect(execRes.status).toBe(200);
      const execBody = (await execRes.json()) as {
        ok: boolean;
        verified: boolean;
        remaining_counts: Record<string, number>;
      };
      expect(execBody.ok).toBe(true);
      expect(execBody.verified).toBe(true);
      expect(execBody.remaining_counts.users).toBe(0);
    } finally {
      f.db.close();
    }
  });

  test("HTTP POST /account/delete + /.well-known/parachute-account capability flag", async () => {
    const f = makeFixture();
    try {
      const { admin, alice, bob } = await seedFullUserArtifacts(f);

      // Capability advertised on /.well-known/parachute-account.
      const capRes = handleAccountCapabilities(
        new Request(`${ISSUER}/.well-known/parachute-account`),
        { db: f.db, issuer: ISSUER },
      );
      const capBody = (await capRes.json()) as { capabilities: { account_delete?: boolean } };
      expect(capBody.capabilities.account_delete).toBe(true);

      const deps = {
        db: f.db,
        issuer: ISSUER,
        configDir: f.homeDir,
        manifestPath: f.manifestPath,
        connectionsStorePath: f.connectionsPath,
        backupDir: f.backupDir,
        runCommand: f.runCommand,
      };

      // Sole admin calling POST /account/delete gets clear 403 error message.
      const adminBearer = (
        await signAccessToken(f.db, {
          sub: admin.id,
          scopes: ["account:self:admin", HOST_ADMIN_SCOPE],
          audience: "account",
          clientId: "parachute-account",
          issuer: ISSUER,
        })
      ).token;
      const adminRes = await handleAccountDelete(
        new Request(`${ISSUER}/account/delete`, {
          method: "POST",
          headers: { authorization: `Bearer ${adminBearer}`, "content-type": "application/json" },
          body: JSON.stringify({}),
        }),
        deps,
      );
      expect(adminRes.status).toBe(403);
      const adminBody = (await adminRes.json()) as { error: string; message: string };
      expect(adminBody.error).toBe("only_admin");
      expect(adminBody.message).toBe("this is the box's only admin; remove the box instead");

      // Third-party narrow token (no shell, no account:self:admin) is refused 403.
      const thirdPartyTok = (
        await signAccessToken(f.db, {
          sub: alice.id,
          scopes: ["vault:alice-personal:read"],
          audience: "vault.alice-personal",
          clientId: "third-party-app",
          issuer: ISSUER,
        })
      ).token;
      const thirdPartyRes = await handleAccountDelete(
        new Request(`${ISSUER}/account/delete`, {
          method: "POST",
          headers: { authorization: `Bearer ${thirdPartyTok}`, "content-type": "application/json" },
          body: JSON.stringify({}),
        }),
        deps,
      );
      expect(thirdPartyRes.status).toBe(403);

      // Non-admin alice cannot erase shared vault via also_vaults.
      const aliceSession = createSession(f.db, { userId: alice.id });
      const csrf = "csrf-alice-token";
      const sharedAttempt = await handleAccountDelete(
        new Request(`${ISSUER}/account/delete`, {
          method: "POST",
          headers: {
            origin: ISSUER,
            cookie: `${SESSION_COOKIE_NAME}=${aliceSession.id}; ${CSRF_COOKIE_NAME}=${csrf}`,
            "x-csrf-token": csrf,
            "content-type": "application/json",
          },
          body: JSON.stringify({ also_vaults: ["team-shared"] }),
        }),
        deps,
      );
      expect(sharedAttempt.status).toBe(403);

      // Non-admin alice erases herself via session cookie + CSRF.
      const selfRes = await handleAccountDelete(
        new Request(`${ISSUER}/account/delete`, {
          method: "POST",
          headers: {
            origin: ISSUER,
            cookie: `${SESSION_COOKIE_NAME}=${aliceSession.id}; ${CSRF_COOKIE_NAME}=${csrf}`,
            "x-csrf-token": csrf,
            "content-type": "application/json",
          },
          body: JSON.stringify({ confirm: alice.username }),
        }),
        deps,
      );
      expect(selfRes.status).toBe(200);
      expect(selfRes.headers.get("set-cookie")).toContain("Max-Age=0");
      const selfBody = (await selfRes.json()) as {
        ok: boolean;
        verified: boolean;
        vaults_erased: { name: string }[];
      };
      expect(selfBody.ok).toBe(true);
      expect(selfBody.verified).toBe(true);
      expect(selfBody.vaults_erased.map((v) => v.name)).toEqual(["alice-personal"]);
      expect(getUserById(f.db, alice.id)).toBeNull();
      // Shared vault and bob still intact.
      expect(existsSync(join(f.homeDir, "vault", "data", "team-shared"))).toBe(true);
      expect(getUserById(f.db, bob.id)).not.toBeNull();

      // Promoted second admin CAN erase themselves (first admin remains).
      setUserVaults(f.db, bob.id, []);
      setHubRoleAdmin(f.db, bob.id);
      const bobShell = (
        await signAccessToken(f.db, {
          sub: bob.id,
          scopes: ["account:self:admin"],
          audience: "account",
          clientId: "parachute-account",
          issuer: ISSUER,
        })
      ).token;
      const bobRes = await handleAccountDelete(
        new Request(`${ISSUER}/account/delete`, {
          method: "POST",
          headers: { authorization: `Bearer ${bobShell}`, "content-type": "application/json" },
          body: JSON.stringify({ confirm: bob.username }),
        }),
        deps,
      );
      expect(bobRes.status).toBe(200);
      expect(getUserById(f.db, bob.id)).toBeNull();
      expect(getUserById(f.db, admin.id)).not.toBeNull();
    } finally {
      f.db.close();
    }
  });

  test("CLI `parachute user erase` handles dry-run, interactive confirmation, --yes, and --json", async () => {
    const f = makeFixture();
    const { alice } = await seedFullUserArtifacts(f);
    const dbPath = hubDbPath(f.homeDir);
    f.db.close();

    const logs: string[] = [];
    const origLog = console.log;
    const origErr = console.error;
    console.log = (...a: unknown[]) => logs.push(a.map(String).join(" "));
    console.error = () => {};

    try {
      const cliDeps = {
        dbPath,
        configDir: f.homeDir,
        manifestPath: f.manifestPath,
        connectionsStorePath: f.connectionsPath,
        backupDir: f.backupDir,
        hubOrigin: ISSUER,
        eraseRunCommand: f.runCommand,
      };

      // 1. Non-interactive without --yes defaults to dry-run JSON and changes nothing.
      logs.length = 0;
      const code1 = await auth(["erase-user", "alice", "--json"], {
        ...cliDeps,
        isInteractive: () => false,
      });
      expect(code1).toBe(0);
      const dryJson = JSON.parse(logs.join("\n")) as {
        ok: boolean;
        dry_run: boolean;
        user: { username: string };
      };
      expect(dryJson.ok).toBe(true);
      expect(dryJson.dry_run).toBe(true);
      expect(dryJson.user.username).toBe("alice");

      // 2. Interactive with wrong confirmation aborts (exit 1) and changes nothing.
      logs.length = 0;
      const code2 = await auth(["erase-user", "alice"], {
        ...cliDeps,
        isInteractive: () => true,
        readLine: async () => "wrong-name",
      });
      expect(code2).toBe(1);

      // 3. --yes --json executes and prints verified receipt.
      logs.length = 0;
      const code3 = await auth(["erase-user", "alice", "--yes", "--json"], {
        ...cliDeps,
        isInteractive: () => false,
      });
      expect(code3).toBe(0);
      const receiptJson = JSON.parse(logs.join("\n")) as {
        ok: boolean;
        verified: boolean;
        remaining_counts: Record<string, number>;
      };
      expect(receiptJson.ok).toBe(true);
      expect(receiptJson.verified).toBe(true);
      expect(receiptJson.remaining_counts.users).toBe(0);
      expect(existsSync(join(f.homeDir, "vault", "data", "alice-personal"))).toBe(false);
    } finally {
      console.log = origLog;
      console.error = origErr;
    }
  });
});

// T-592 S3-C1, S3-C2: two holes the pre-beta audit found in #300's erase, for an admin.
describe("T-592: an erased or locked admin can't act", () => {
  const eraseDepsOf = (f: Fixture) => ({
    db: f.db,
    issuer: ISSUER,
    configDir: f.homeDir,
    manifestPath: f.manifestPath,
    connectionsStorePath: f.connectionsPath,
    backupDir: f.backupDir,
    runCommand: f.runCommand,
  });

  test("S3-C1: an erased admin's host-admin bearer (no tokens row, 10-min life) is refused at once", async () => {
    const f = makeFixture();
    try {
      const { alice, bob } = await seedFullUserArtifacts(f);
      setUserVaults(f.db, bob.id, []);
      setHubRoleAdmin(f.db, bob.id);
      // What the admin SPA holds: minted from the session, never written to `tokens` (admin-host-admin-token.ts).
      const bobBearer = (
        await signAccessToken(f.db, {
          sub: bob.id,
          scopes: [HOST_ADMIN_SCOPE],
          audience: "hub",
          clientId: "parachute-hub-spa",
          issuer: ISSUER,
          ttlSeconds: 600,
        })
      ).token;
      const asBob = () =>
        new Request(`${ISSUER}/api/users/${alice.id}/erase`, {
          method: "POST",
          headers: { authorization: `Bearer ${bobBearer}`, "content-type": "application/json" },
          body: JSON.stringify({ dry_run: true }),
        });
      expect((await requireScope(f.db, asBob(), HOST_ADMIN_SCOPE, [ISSUER])).sub).toBe(bob.id);
      const before = await handleEraseUser(asBob(), alice.id, eraseDepsOf(f));
      expect(before.status, await before.clone().text()).toBe(200);

      const receipt = await eraseUser(bob.id, eraseDepsOf(f));
      expect(receipt.verified).toBe(true);
      expect(getUserById(f.db, bob.id)).toBeNull();

      const refused = await requireScope(f.db, asBob(), HOST_ADMIN_SCOPE, [ISSUER]).catch((e) => e);
      expect(refused).toBeInstanceOf(AdminAuthError);
      expect((refused as AdminAuthError).status).toBe(401);
      expect((await handleEraseUser(asBob(), alice.id, eraseDepsOf(f))).status).toBe(401);
      // Every hub route that reads a bearer goes through validateAccessToken (POST /api/auth/mint-token,
      // validateHostAdminToken's module routes, …), so the check lives there.
      await expect(validateAccessToken(f.db, bobBearer, [ISSUER])).rejects.toThrow(
        /no longer exists/,
      );
      expect(getUserById(f.db, alice.id)).not.toBeNull();
    } finally {
      f.db.close();
    }
  });

  test("S3-C1: a token with a tokens row and a service subject (no user) still works", async () => {
    const f = makeFixture();
    try {
      await seedFullUserArtifacts(f);
      const signed = await signAccessToken(f.db, {
        sub: "scribe",
        scopes: [HOST_ADMIN_SCOPE],
        audience: "hub",
        clientId: "parachute-cli",
        issuer: ISSUER,
        ttlSeconds: 3600,
      });
      recordTokenMint(f.db, {
        jti: signed.jti,
        subject: "scribe",
        clientId: "parachute-cli",
        scopes: [HOST_ADMIN_SCOPE],
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        createdVia: "operator_mint",
      });
      const req = new Request(`${ISSUER}/api/users`, {
        headers: { authorization: `Bearer ${signed.token}` },
      });
      expect((await requireScope(f.db, req, HOST_ADMIN_SCOPE, [ISSUER])).sub).toBe("scribe");
    } finally {
      f.db.close();
    }
  });

  test("S3-C2: POST /account/delete from a locked admin session is refused 423; unlocked, it goes ahead", async () => {
    const f = makeFixture();
    try {
      const { bob } = await seedFullUserArtifacts(f);
      setUserVaults(f.db, bob.id, []);
      setHubRoleAdmin(f.db, bob.id);
      await setPin(f.db, "246810");
      _resetUnlockStateForTest();
      const session = createSession(f.db, { userId: bob.id });
      const csrf = "csrf-bob-token";
      const del = () =>
        handleAccountDelete(
          new Request(`${ISSUER}/account/delete`, {
            method: "POST",
            headers: {
              origin: ISSUER,
              cookie: `${SESSION_COOKIE_NAME}=${session.id}; ${CSRF_COOKIE_NAME}=${csrf}`,
              "x-csrf-token": csrf,
              "content-type": "application/json",
            },
            body: JSON.stringify({ confirm: bob.username }),
          }),
          eraseDepsOf(f),
        );
      const locked = await del();
      expect(locked.status).toBe(423);
      expect(((await locked.json()) as { error: string }).error).toBe("locked");
      expect(getUserById(f.db, bob.id)).not.toBeNull();

      recordUnlock(session.id, 600);
      const ok = await del();
      expect(ok.status).toBe(200);
      expect(getUserById(f.db, bob.id)).toBeNull();
    } finally {
      _resetUnlockStateForTest();
      f.db.close();
    }
  });
});
