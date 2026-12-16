/**
 * End-to-end integration & full leak-sweep tests for T-641 K2:
 *   - Hub JWT `permissions.skills_pin` validation (absent, "none", 64-hex, fail-closed 401 on malformed)
 *   - `GET /api/skills` atomic snapshot, tag-limited key refusal, and withholding on "none" / stale pin
 *   - `if_skills_rev` + `skills_rev_after` atomicity across REST and MCP writes
 *   - Full visibility leak sweep across EVERY MCP tool, Skills extension, attachment ticket/bytes,
 *     and EVERY REST route (including `GET /api/export`) with `"none"` and stale `skills_pin`
 *   - TOCTOU barriers when an owner edits a skill mid-request
 */
import { describe, test, expect, beforeAll, afterAll, beforeEach, afterEach } from "bun:test";
import { mkdirSync, rmSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { generateKeyPair, exportJWK, SignJWT } from "jose";
import { assetsDir, readVaultConfig, writeVaultConfig } from "./config.ts";
import { clearVaultStoreCache, getVaultStore } from "./vault-store.ts";
import { authenticateVaultRequest, type AuthResult } from "./auth.ts";
import { resetJwksCache, resetRevocationCache } from "./hub-jwt.ts";
import { route } from "./routing.ts";
import { generateScopedMcpTools, scopedProjection } from "./mcp-tools.ts";
import { vaultSkillSource } from "./mcp-skills.ts";
import { handleTicketSpend, resetSharedAttachmentTicketProviderForTests } from "./attachment-tickets.ts";
import { generateMcpTools } from "../core/src/mcp.ts";
import { computeSkillsRev, skillsHiddenForPin } from "../core/src/skills-rev.ts";

const V = "pinvault";
const SKILL_SECRET = "TOP_SECRET_SKILL_DIRECTIVE_X9Z7Q";
const SUBSKILL_SECRET = "TOP_SECRET_SUBSKILL_DIRECTIVE_M4K2P";
const ATT_SECRET = "TOP_SECRET_SKILL_ATTACHMENT_BYTES_W8V3";
const DELETED_SKILL_SECRET = "TOP_SECRET_DELETED_SKILL_HISTORY_J2L9";
const NORMAL_TEXT = "Ordinary shared note about hiking trails.";

interface Keypair {
  privateKey: CryptoKey;
  publicJwk: { kty: string; n: string; e: string; kid: string; alg: string; use: string };
  kid: string;
}

let kp: Keypair;
let hubServer: ReturnType<typeof Bun.serve>;
let hubOrigin: string;
let tmpHome: string;
let prevHome: string | undefined;
let prevHubOrigin: string | undefined;
let prevJwksOrigin: string | undefined;

async function mintJwt(opts: {
  scopes?: string[];
  permissions?: Record<string, unknown>;
  member?: boolean;
}): Promise<string> {
  const payload: Record<string, unknown> = {
    scope: (opts.scopes ?? [`vault:${V}:read`, `vault:${V}:write`]).join(" "),
    client_id: "test-client",
    jti: `jti-${Math.random().toString(36).slice(2)}`,
    vault_scope: [V],
  };
  if (opts.permissions !== undefined) payload.permissions = opts.permissions;
  if (opts.member) payload.member = [V];
  return await new SignJWT(payload)
    .setProtectedHeader({ alg: "RS256", kid: kp.kid })
    .setIssuer(hubOrigin)
    .setSubject("member-alice")
    .setAudience(`vault.${V}`)
    .setIssuedAt()
    .setExpirationTime("10m")
    .sign(kp.privateKey);
}

async function api(path: string, token: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("Authorization", `Bearer ${token}`);
  if (init.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  const fullPath = `/vault/${V}${path}`;
  const pathname = fullPath.split("?")[0]!;
  return await route(new Request(`http://localhost${fullPath}`, { ...init, headers }), pathname);
}

function assertZeroSkillLeak(label: string, payload: unknown): void {
  const text = typeof payload === "string" ? payload : JSON.stringify(payload);
  for (const secret of [SKILL_SECRET, SUBSKILL_SECRET, ATT_SECRET, DELETED_SKILL_SECRET]) {
    expect(text, `${label} leaked ${secret}`).not.toContain(secret);
  }
}

beforeAll(async () => {
  const { privateKey, publicKey } = await generateKeyPair("RS256", { extractable: true });
  const jwk = await exportJWK(publicKey);
  kp = { privateKey, publicJwk: { kty: "RSA", n: jwk.n!, e: jwk.e!, kid: "k1", alg: "RS256", use: "sig" }, kid: "k1" };
  hubServer = Bun.serve({
    port: 0,
    fetch(req) {
      const p = new URL(req.url).pathname;
      if (p === "/.well-known/jwks.json") return Response.json({ keys: [kp.publicJwk] });
      if (p === "/.well-known/parachute-revocation.json") {
        return Response.json({ generated_at: new Date().toISOString(), jtis: [] });
      }
      return new Response("not found", { status: 404 });
    },
  });
  hubOrigin = `http://127.0.0.1:${hubServer.port}`;
});

afterAll(() => {
  hubServer.stop(true);
});

beforeEach(async () => {
  tmpHome = join(tmpdir(), `vault-skills-pin-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(join(tmpHome, "vault", "data"), { recursive: true });
  prevHome = process.env.PARACHUTE_HOME;
  prevHubOrigin = process.env.PARACHUTE_HUB_ORIGIN;
  prevJwksOrigin = process.env.PARACHUTE_HUB_JWKS_ORIGIN;
  process.env.PARACHUTE_HOME = tmpHome;
  process.env.PARACHUTE_HUB_ORIGIN = hubOrigin;
  process.env.PARACHUTE_HUB_JWKS_ORIGIN = hubOrigin;
  resetJwksCache();
  resetRevocationCache();
  resetSharedAttachmentTicketProviderForTests();
  clearVaultStoreCache();
  writeVaultConfig({ name: V, api_keys: [], created_at: new Date().toISOString() });
  const store = getVaultStore(V);
});

afterEach(() => {
  clearVaultStoreCache();
  resetSharedAttachmentTicketProviderForTests();
  if (prevHome === undefined) delete process.env.PARACHUTE_HOME;
  else process.env.PARACHUTE_HOME = prevHome;
  if (prevHubOrigin === undefined) delete process.env.PARACHUTE_HUB_ORIGIN;
  else process.env.PARACHUTE_HUB_ORIGIN = prevHubOrigin;
  if (prevJwksOrigin === undefined) delete process.env.PARACHUTE_HUB_JWKS_ORIGIN;
  else process.env.PARACHUTE_HUB_JWKS_ORIGIN = prevJwksOrigin;
  if (existsSync(tmpHome)) rmSync(tmpHome, { recursive: true, force: true });
});

describe("auth permissions.skills_pin parsing (T-641 K2)", () => {
  test("accepts absent, 'none', and 64-hex; rejects malformed skills_pin fail-closed with 401", async () => {
    const cfg = readVaultConfig(V)!;
    const reqFor = (tok: string) =>
      new Request(`http://localhost/vault/${V}/api/notes`, { headers: { Authorization: `Bearer ${tok}` } });

    const rNone = await authenticateVaultRequest(reqFor(await mintJwt({})), cfg);
    expect("error" in rNone).toBe(false);
    expect((rNone as AuthResult).skills_pin).toBeNull();

    const rPinNone = await authenticateVaultRequest(reqFor(await mintJwt({ permissions: { skills_pin: "none" } })), cfg);
    expect("error" in rPinNone).toBe(false);
    expect((rPinNone as AuthResult).skills_pin).toBe("none");

    const hex = "a".repeat(64);
    const rPinHex = await authenticateVaultRequest(reqFor(await mintJwt({ permissions: { skills_pin: hex } })), cfg);
    expect("error" in rPinHex).toBe(false);
    expect((rPinHex as AuthResult).skills_pin).toBe(hex);

    for (const bad of [null, "", "NONE", "A".repeat(64), "a".repeat(63), 123, []]) {
      const badTok = await mintJwt({ permissions: { skills_pin: bad } });
      const res = await authenticateVaultRequest(reqFor(badTok), cfg);
      expect("error" in res, `bad=${JSON.stringify(bad)}`).toBe(true);
      expect((res as { error: Response }).error.status).toBe(401);
    }
  });
});

describe("GET /api/skills and if_skills_rev preconditions (T-641 K2)", () => {
  test("GET /api/skills returns atomic snapshot, refuses tag-limited keys, and withholds on stale/'none' pin", async () => {
    const store = getVaultStore(V);
    const skill = await store.createNote(SKILL_SECRET, {
      path: "Skills/Editorial",
      tags: ["parachute/skill"],
      metadata: { description: "Editorial working rules" },
      actor: "owner",
      via: "api",
      skillAuthority: "caller-may",
    });
    const rev = computeSkillsRev(store.db);

    // Unpinned read key gets full atomic snapshot
    const readTok = await mintJwt({ scopes: [`vault:${V}:read`] });
    const res = await api("/api/skills", readTok);
    expect(res.status).toBe(200);
    const body: any = await res.json();
    expect(body.rev).toBe(rev);
    expect(body.skills).toHaveLength(1);
    expect(body.skills[0]).toMatchObject({
      id: skill.id,
      path: "Skills/Editorial",
      name: "editorial",
      body: SKILL_SECRET,
      fields: { description: "Editorial working rules" },
      last_updated_by: "owner",
    });

    // Matching skills_pin gets 200 snapshot
    const matchTok = await mintJwt({ scopes: [`vault:${V}:read`], permissions: { skills_pin: rev } });
    const resMatch = await api("/api/skills", matchTok);
    expect(resMatch.status).toBe(200);
    expect((await resMatch.json()).rev).toBe(rev);

    // Tag-limited key is refused (403 tag_scope_violation)
    const scopedTok = await mintJwt({ scopes: [`vault:${V}:read`], permissions: { scoped_tags: ["parachute/skill"] } });
    const resScoped = await api("/api/skills", scopedTok);
    expect(resScoped.status).toBe(403);
    const scopedBody: any = await resScoped.json();
    expect(scopedBody.error_type).toBe("tag_scope_violation");
    assertZeroSkillLeak("GET /api/skills tag-scoped", scopedBody);

    // skills_pin: "none" is refused with withheld: true and ZERO skill text or live rev
    const noneTok = await mintJwt({ scopes: [`vault:${V}:read`], permissions: { skills_pin: "none" } });
    const resNone = await api("/api/skills", noneTok);
    expect(resNone.status).toBe(403);
    const noneBody: any = await resNone.json();
    expect(noneBody.error_type).toBe("skills_withheld");
    expect(noneBody.withheld).toBe(true);
    assertZeroSkillLeak("GET /api/skills pin=none", noneBody);
    expect(JSON.stringify(noneBody)).not.toContain(rev);

    // Stale pin (after edit) is refused with withheld: true and ZERO skill text or new rev
    await store.updateNote(skill.id, { content: `${SKILL_SECRET} v2`, skillAuthority: "caller-may" });
    const newRev = computeSkillsRev(store.db);
    expect(newRev).not.toBe(rev);
    const resStale = await api("/api/skills", matchTok);
    expect(resStale.status).toBe(403);
    const staleBody: any = await resStale.json();
    expect(staleBody.error_type).toBe("skills_withheld");
    expect(staleBody.withheld).toBe(true);
    assertZeroSkillLeak("GET /api/skills stale pin", staleBody);
    expect(JSON.stringify(staleBody)).not.toContain(newRev);
  });

  test("if_skills_rev match/mismatch + skills_rev_after atomicity over REST and MCP", async () => {
    const adminTok = await mintJwt({ scopes: [`vault:${V}:read`, `vault:${V}:write`, `vault:${V}:admin`] });
    const snap0: any = await (await api("/api/skills", adminTok)).json();
    const rev0: string = snap0.rev;

    // 1. REST POST /api/notes with matching if_skills_rev
    const rCreate = await api("/api/notes", adminTok, {
      method: "POST",
      body: JSON.stringify({
        path: "Skills/Rule1",
        tags: ["parachute/skill"],
        metadata: { description: "First rule" },
        content: "Body v1",
        if_skills_rev: rev0,
      }),
    });
    expect(rCreate.status).toBe(201);
    const created: any = await rCreate.json();
    const rev1: string = created.skills_rev_after;
    expect(rev1).toBeTruthy();
    expect(rev1).not.toBe(rev0);
    expect(rCreate.headers.get("X-Parachute-Skills-Rev-After")).toBe(rev1);
    expect((await (await api("/api/skills", adminTok)).json()).rev).toBe(rev1);

    // 2. REST PATCH with stale if_skills_rev -> 409 skills_changed, zero mutation
    const rStale = await api(`/api/notes/${created.id}`, adminTok, {
      method: "PATCH",
      body: JSON.stringify({ content: "Should not apply", force: true, if_skills_rev: rev0 }),
    });
    expect(rStale.status).toBe(409);
    const staleErr: any = await rStale.json();
    expect(staleErr.error_type).toBe("skills_changed");
    expect(staleErr.current_skills_rev).toBe(rev1);
    expect(staleErr.expected_skills_rev).toBe(rev0);
    expect((await getVaultStore(V).getNote(created.id))!.content).toBe("Body v1");

    // 3. REST PATCH with matching if_skills_rev -> 200 + updated skills_rev_after
    const rPatch = await api(`/api/notes/${created.id}`, adminTok, {
      method: "PATCH",
      body: JSON.stringify({ content: "Body v2", force: true, if_skills_rev: rev1 }),
    });
    expect(rPatch.status).toBe(200);
    const patched: any = await rPatch.json();
    const rev2: string = patched.skills_rev_after;
    expect(rev2).not.toBe(rev1);
    expect((await (await api("/api/skills", adminTok)).json()).rev).toBe(rev2);

    // 4. REST restore with stale vs matching if_skills_rev
    const rRestoreStale = await api(`/api/notes/${created.id}/restore`, adminTok, {
      method: "POST",
      body: JSON.stringify({ version_ix: 0, if_updated_at: patched.updatedAt, if_skills_rev: rev1 }),
    });
    expect(rRestoreStale.status).toBe(409);
    const rRestoreOk = await api(`/api/notes/${created.id}/restore`, adminTok, {
      method: "POST",
      body: JSON.stringify({ version_ix: 0, if_updated_at: patched.updatedAt, if_skills_rev: rev2 }),
    });
    expect(rRestoreOk.status).toBe(200);
    const restored: any = await rRestoreOk.json();
    const rev3: string = restored.skills_rev_after;
    expect(rev3).toBe(rev1); // restored back to v1 body!

    // 5. MCP create-record / update-record / delete-record with if_skills_rev
    const adminAuth: AuthResult = {
      permission: "full",
      scopes: [`vault:${V}:read`, `vault:${V}:write`, `vault:${V}:admin`],
      legacyDerived: false,
      scoped_tags: null,
      vault_name: null,
      caller_jti: null,
      actor: "owner",
      via: "mcp",
    };
    const tools = generateScopedMcpTools(V, adminAuth);
    const createRec = tools.find((t) => t.name === "create-record")!;
    const updateRec = tools.find((t) => t.name === "update-record")!;
    const deleteRec = tools.find((t) => t.name === "delete-record")!;

    // Stale if_skills_rev on MCP create-record rejects
    let mcpConflict: any;
    try {
      await createRec.execute({
        path: "Skills/Rule2",
        types: ["parachute/skill"],
        fields: { description: "Second rule" },
        body: "Rule 2 body",
        if_skills_rev: rev0,
      });
    } catch (e) {
      mcpConflict = e;
    }
    expect(mcpConflict?.code).toBe("SKILLS_CHANGED");
    expect(mcpConflict?.error_type).toBe("skills_changed");

    // Matching if_skills_rev on MCP create-record succeeds + returns skills_rev_after
    const mcpCreated: any = await createRec.execute({
      path: "Skills/Rule2",
      types: ["parachute/skill"],
      fields: { description: "Second rule" },
      body: "Rule 2 body",
      if_skills_rev: rev3,
    });
    const rev4: string = mcpCreated.skills_rev_after;
    expect(rev4).toBe(computeSkillsRev(getVaultStore(V).db));

    // MCP update-record with matching if_skills_rev
    const mcpUpdated: any = await updateRec.execute({
      id: mcpCreated.id,
      body: "Rule 2 body v2",
      force: true,
      if_skills_rev: rev4,
    });
    const rev5: string = mcpUpdated.skills_rev_after;
    expect(rev5).toBe(computeSkillsRev(getVaultStore(V).db));
    expect(rev5).not.toBe(rev4);

    // MCP delete-record with stale then matching if_skills_rev
    let delErr: any;
    try {
      await deleteRec.execute({ id: mcpCreated.id, if_skills_rev: rev4 });
    } catch (e) {
      delErr = e;
    }
    expect(delErr?.code).toBe("SKILLS_CHANGED");

    const mcpDeleted: any = await deleteRec.execute({ id: mcpCreated.id, if_skills_rev: rev5 });
    expect(mcpDeleted.skills_rev_after).toBe(rev3);
    expect(computeSkillsRev(getVaultStore(V).db)).toBe(rev3);

    // REST DELETE with stale then matching if_skills_rev
    const rDelStale = await api(`/api/notes/${created.id}?if_skills_rev=${rev4}`, adminTok, { method: "DELETE" });
    expect(rDelStale.status).toBe(409);
    const rDelOk = await api(`/api/notes/${created.id}?if_skills_rev=${rev3}`, adminTok, { method: "DELETE" });
    expect(rDelOk.status).toBe(200);
    const delBody: any = await rDelOk.json();
    expect(delBody.skills_rev_after).toBe(rev0);

    // Token with withheld skills passing if_skills_rev NEVER gets current_skills_rev leaked
    const pinNoneTok = await mintJwt({ scopes: [`vault:${V}:read`, `vault:${V}:write`], permissions: { skills_pin: "none" } });
    const probe = await api("/api/notes", pinNoneTok, {
      method: "POST",
      body: JSON.stringify({ path: "Notes/Probe", content: "hi", if_skills_rev: "f".repeat(64) }),
    });
    expect(probe.status).toBe(409);
    const probeBody: any = await probe.json();
    expect(probeBody.error_type).toBe("skills_changed");
    expect(probeBody.current_skills_rev).toBeUndefined();
    expect(JSON.stringify(probeBody)).not.toContain(rev0);
  });
});

describe("Full visibility sweep across EVERY MCP tool & REST route for skills_pin='none' and stale pin (T-641 K2)", () => {
  test("zero bytes of skill text leak across every read, search, link, expand, attachment, version, Skills ext, and export surface", async () => {
    const store = getVaultStore(V);

    // Schema 34: a built-in type has no subtypes, so the "second kind" of skill is a skill record that also carries
    // a type of the vault's own. Asking for that type must withhold it just as asking for parachute/skill does.
    await store.upsertTagRecord("skill-sub", { fields: { level: { type: "string" } } });

    // Seed primary skill + edit it so it has version history
    const skill = await store.createNote(`Line 1\n${SKILL_SECRET}\nLine 3`, {
      path: "Skills/Brand",
      tags: ["parachute/skill"],
      metadata: { description: `Guide ${SKILL_SECRET}`, summary: `Summary ${SKILL_SECRET}` },
      skillAuthority: "caller-may",
    });
    await store.updateNote(skill.id, {
      content: `Line 1 updated\n${SKILL_SECRET}\nLine 3`,
      skillAuthority: "caller-may",
    });

    // Seed a skill that also carries a vault type
    const subSkill = await store.createNote(SUBSKILL_SECRET, {
      path: "Skills/SubBrand",
      tags: ["parachute/skill", "skill-sub"],
      metadata: { description: `Sub ${SUBSKILL_SECRET}` },
      skillAuthority: "caller-may",
    });

    // Seed deleted skill (still has tombstone/versions)
    const deletedSkill = await store.createNote(DELETED_SKILL_SECRET, {
      path: "Skills/OldRule",
      tags: ["parachute/skill"],
      metadata: { description: "Old rule" },
      skillAuthority: "caller-may",
    });
    await store.deleteNote(deletedSkill.id, { skillAuthority: "caller-may" });

    // Seed attachment on skill (with bytes on disk)
    const attRel = "2026-12-08/skill-doc.txt";
    mkdirSync(join(assetsDir(V), "2026-12-08"), { recursive: true });
    writeFileSync(join(assetsDir(V), attRel), ATT_SECRET);
    const skillAtt = await store.addAttachment(
      skill.id,
      attRel,
      "text/plain",
      { original_name: "skill-doc.txt", size: ATT_SECRET.length },
      { skillAuthority: "caller-may" },
    );

    // Seed two regular notes: one links TO skill (wikilink + structured), another linked FROM skill (so skill is a hop!)
    const noteA = await store.createNote(`${NORMAL_TEXT}\nSee [[Skills/Brand]] and [[Skills/SubBrand]].`, {
      path: "Notes/Alpha",
      tags: ["note"],
      skillAuthority: "caller-may",
    });
    const noteB = await store.createNote("Target note beyond skill hop.", {
      path: "Notes/Beta",
      tags: ["note"],
      skillAuthority: "caller-may",
    });
    const untagged = await store.createNote("Untagged plain note must stay visible.", {
      path: "Notes/Untagged",
      skillAuthority: "caller-may",
    });
    await store.createLink(noteA.id, skill.id, "uses");
    await store.createLink(skill.id, noteB.id, "leads-to");

    // Capture live rev BEFORE owner makes a silent-timestamp edit (producing a stale pin!)
    const revBeforeEdit = computeSkillsRev(store.db);

    // Verify matching pin CAN read skills before the edit
    const matchAuth: AuthResult = {
      permission: "full",
      scopes: [`vault:${V}:read`, `vault:${V}:write`],
      legacyDerived: false,
      scoped_tags: null,
      vault_name: null,
      caller_jti: null,
      actor: "member-alice",
      via: "mcp",
      member: true,
      skills_pin: revBeforeEdit,
    };
    const matchTools = generateScopedMcpTools(V, matchAuth);
    const matchRead: any = await matchTools.find((t) => t.name === "query-records")!.execute({ id: skill.id });
    expect(matchRead.body).toContain(SKILL_SECRET);

    // Mint a download ticket WHILE pin matches — we'll test spending it AFTER the owner edits!
    const dlTicketRes: any = await matchTools.find((t) => t.name === "request-attachment-download")!.execute({
      attachment_id: skillAtt.id,
    });
    const dlTicketId = String(dlTicketRes.url).split("/tickets/").pop()!;

    // Owner edits the skill (with skipUpdatedAt: true so updated_at doesn't even move!)
    await store.updateNote(skill.id, {
      content: `Line 1 silent edit\n${SKILL_SECRET}\nLine 3`,
      skipUpdatedAt: true,
      skillAuthority: "caller-may",
    });
    expect(computeSkillsRev(store.db)).not.toBe(revBeforeEdit);

    // Spending the previously-minted download ticket MUST NOW FAIL (404, zero bytes)!
    const spentAfterEdit = await handleTicketSpend(
      new Request(`http://localhost/vault/${V}/tickets/${dlTicketId}`, { method: "GET" }),
      dlTicketId,
      V,
      store,
    );
    expect(spentAfterEdit.status).toBe(404);
    assertZeroSkillLeak("download ticket spend after skill edit", await spentAfterEdit.text());

    // Now sweep BOTH cases: skills_pin = "none" AND skills_pin = stale revBeforeEdit!
    for (const [label, pin] of [["pin=none", "none"], ["pin=stale", revBeforeEdit]] as const) {
      const memberTok = await mintJwt({
        scopes: [`vault:${V}:read`, `vault:${V}:write`],
        permissions: { skills_pin: pin },
        member: true,
      });
      const memberAuth: AuthResult = {
        ...matchAuth,
        skills_pin: pin,
      };
      const tools = generateScopedMcpTools(V, memberAuth);
      const q = tools.find((t) => t.name === "query-records")!;
      const createRec = tools.find((t) => t.name === "create-record")!;
      const findPath = tools.find((t) => t.name === "find-path")!;
      const readAtt = tools.find((t) => t.name === "read-attachment")!;
      const attUrl = tools.find((t) => t.name === "attachment-url")!;
      const vaultInfo = tools.find((t) => t.name === "vault-info")!;
      const listTypes = tools.find((t) => t.name === "list-types")!;
      const doctor = tools.find((t) => t.name === "doctor")!;

      // --- MCP SWEEP ---
      // 1. List all records: sees regular & untagged notes, ZERO skills
      const allList: any = await q.execute({ include_body: true });
      const allRecs = Array.isArray(allList) ? allList : allList.records;
      const allIds = allRecs.map((r: any) => r.id);
      expect(allIds).toContain(noteA.id);
      expect(allIds).toContain(noteB.id);
      expect(allIds).toContain(untagged.id);
      expect(allIds).not.toContain(skill.id);
      expect(allIds).not.toContain(subSkill.id);
      assertZeroSkillLeak(`${label} MCP list`, allList);

      // 2. Explicit query for type: "parachute/skill" -> empty + withheld: true; for a vault type a skill carries -> empty
      const bySkillType: any = await q.execute({ type: "parachute/skill", include_body: true });
      expect(bySkillType.records).toEqual([]);
      expect(bySkillType.withheld).toBe(true);
      assertZeroSkillLeak(`${label} MCP type=skill`, bySkillType);

      // A vault type the skill also carries isn't a skill type, so no withheld flag; the skill record is still left out.
      const bySubType: any = await q.execute({ type: "skill-sub", include_body: true });
      expect(bySubType.records ?? bySubType).toEqual([]);
      assertZeroSkillLeak(`${label} MCP type=skill-sub`, bySubType);

      // 3. By id, path, basename -> not_found
      for (const ref of [skill.id, "Skills/Brand", "Brand", subSkill.id, "Skills/SubBrand"]) {
        const res = await q.execute({ id: ref });
        expect((res as any).error_type, `${label} MCP id=${ref}`).toBe("not_found");
        assertZeroSkillLeak(`${label} MCP id=${ref}`, res);
      }

      // 4. lines & find on skill -> not_found
      const linesRes = await q.execute({ id: skill.id, lines: { from: 1, to: 3 } });
      expect((linesRes as any).error_type).toBe("not_found");
      assertZeroSkillLeak(`${label} MCP lines`, linesRes);

      const findRes = await q.execute({ id: skill.id, find: SKILL_SECRET });
      expect((findRes as any).error_type).toBe("not_found");
      assertZeroSkillLeak(`${label} MCP find`, findRes);

      // 5. search (keyword) for skill secret -> empty, zero leak (and ordinary text still found!)
      const searchSkill = await q.execute({ search: SKILL_SECRET, include_body: true });
      expect(Array.isArray(searchSkill) ? searchSkill : (searchSkill as any).records).toEqual([]);
      assertZeroSkillLeak(`${label} MCP search skill`, searchSkill);

      const searchNormal: any = await q.execute({ search: "hiking", include_body: true });
      const normalHits = Array.isArray(searchNormal) ? searchNormal : searchNormal.records;
      expect(normalHits.map((r: any) => r.id)).toContain(noteA.id);
      assertZeroSkillLeak(`${label} MCP search normal`, searchNormal);

      // 6. near: anchored at skill -> not_found; anchored at noteA -> cannot reach skill OR noteB through skill hop!
      const nearSkill = await q.execute({ near: { id: skill.id, depth: 2 } });
      expect((nearSkill as any).error_type).toBe("not_found");
      assertZeroSkillLeak(`${label} MCP near skill anchor`, nearSkill);

      const nearFromA: any = await q.execute({ near: { id: noteA.id, depth: 3 }, include_body: true });
      const nearIds = (Array.isArray(nearFromA) ? nearFromA : nearFromA.records).map((r: any) => r.id);
      expect(nearIds).not.toContain(skill.id);
      expect(nearIds).not.toContain(noteB.id); // blocked through skill hop!
      assertZeroSkillLeak(`${label} MCP near from A`, nearFromA);

      // 7. expand_links: BOTH full and summary modes leave [[Skills/Brand]] unresolved (zero skill text!)
      for (const mode of ["full", "summary"] as const) {
        const expanded: any = await q.execute({ id: noteA.id, expand_links: true, expand_mode: mode, include_links: true });
        expect(expanded.id).toBe(noteA.id);
        expect(expanded.body).toContain("[[Skills/Brand]]");
        expect(expanded.links).toEqual({ out: [], in: [] }); // the link to the skill is not there (T-655 D11 grouped shape)
        assertZeroSkillLeak(`${label} MCP expand_links=${mode}`, expanded);
      }

      // 8. aggregate excludes skills
      const aggCount: any = await q.execute({ aggregate: { op: "count" } });
      expect(aggCount[0].value).toBe(3); // noteA, noteB, untagged only!
      assertZeroSkillLeak(`${label} MCP aggregate`, aggCount);

      // 9. versions (live skill AND deleted skill) -> not_found
      for (const targetId of [skill.id, deletedSkill.id]) {
        const verList = await q.execute({ versions: { id: targetId } });
        expect((verList as any).error_type, `${label} MCP versions list ${targetId}`).toBe("not_found");
        assertZeroSkillLeak(`${label} MCP versions list`, verList);

        const verGet = await q.execute({ versions: { id: targetId, version_ix: 0 } });
        expect((verGet as any).error_type, `${label} MCP version 0 ${targetId}`).toBe("not_found");
        assertZeroSkillLeak(`${label} MCP version 0`, verGet);
      }

      // 10. find-path across skill hop -> null
      const hopPath = await findPath.execute({ source: noteA.id, target: noteB.id, max_depth: 4 });
      expect(hopPath).toBeNull();
      const toSkillPath = await findPath.execute({ source: noteA.id, target: skill.id, max_depth: 4 });
      expect(toSkillPath).toBeNull();

      // 11. create-record with if_exists: "ignore" targeting hidden skill's path -> PATH_CONFLICT (never returns skill!)
      let ignoreErr: any;
      try {
        await createRec.execute({ path: "Skills/Brand", body: "probe", if_exists: "ignore" });
      } catch (e) {
        ignoreErr = e;
      }
      expect(ignoreErr?.code ?? ignoreErr?.error_type).toMatch(/PATH_CONFLICT|path_conflict/);
      assertZeroSkillLeak(`${label} MCP create if_exists=ignore`, ignoreErr?.message ?? ignoreErr);

      // 12. read-attachment & attachment-url on skill attachment -> not_found
      let attReadErr: any;
      try {
        await readAtt.execute({ attachment_id: skillAtt.id });
      } catch (e) {
        attReadErr = e;
      }
      expect(attReadErr?.error_type).toBe("not_found");
      assertZeroSkillLeak(`${label} MCP read-attachment`, attReadErr?.message ?? attReadErr);

      let attUrlErr: any;
      try {
        await attUrl.execute({ action: "download", attachment_id: skillAtt.id });
      } catch (e) {
        attUrlErr = e;
      }
      expect(attUrlErr?.error_type).toBe("not_found");
      assertZeroSkillLeak(`${label} MCP attachment-url`, attUrlErr?.message ?? attUrlErr);

      // 13. MCP Skills extension: server skills stay, vault skills completely withheld
      const skillSource = vaultSkillSource({
        vaultName: V,
        projection: () => scopedProjection(V, memberAuth),
        queryRecords: q,
        isWithheld: () => skillsHiddenForPin(store.db, memberAuth.skills_pin),
      });
      const extList = await skillSource.list();
      expect(extList.skills.map((s) => s.frontmatter.name)).toEqual(["vault-guide", "pages-and-applets"]);
      expect(await skillSource.get("skill://vault/brand/SKILL.md")).toBeUndefined();
      expect(await skillSource.read("skill://vault/brand/SKILL.md")).toBeUndefined();
      const extResources = await skillSource.listResources();
      expect(extResources.map((r) => r.uri)).not.toContain("skill://vault/brand/SKILL.md");
      assertZeroSkillLeak(`${label} MCP Skills ext`, { extList, extResources });

      // 14. vault-info / list-types / doctor exclude hidden skills
      const vi: any = await vaultInfo.execute({ include_stats: true });
      expect(vi.skills_withheld).toBe(true);
      expect(vi.map.total_notes).toBe(3);
      expect(vi.stats.totalNotes).toBe(3);
      assertZeroSkillLeak(`${label} MCP vault-info`, vi);

      const lt: any = await listTypes.execute({});
      const skillTagRow = (Array.isArray(lt) ? lt : lt.types).find((t: any) => t.name === "parachute/skill");
      if (skillTagRow) expect(skillTagRow.count).toBe(0);
      assertZeroSkillLeak(`${label} MCP list-types`, lt);

      const doc: any = await doctor.execute({});
      assertZeroSkillLeak(`${label} MCP doctor`, doc);

      // --- REST SWEEP ---
      // 15. REST GET /api/notes, /api/records?type=skill
      const rAll = await api("/api/notes?include_content=true", memberTok);
      expect(rAll.status).toBe(200);
      const rAllBody = await rAll.json();
      expect(rAllBody.map((n: any) => n.id)).not.toContain(skill.id);
      expect(rAllBody.map((n: any) => n.id)).not.toContain(subSkill.id);
      assertZeroSkillLeak(`${label} REST GET /api/notes`, rAllBody);

      const rSkillQ = await api("/api/notes?tag=parachute%2Fskill&include_content=true", memberTok);
      expect(rSkillQ.status).toBe(200);
      expect(rSkillQ.headers.get("X-Parachute-Skills-Withheld")).toBe("true");
      expect(await rSkillQ.json()).toEqual([]);

      // 16. REST GET /api/notes/:id (id, path, lines, find, expand_links full & summary, include_links) & HEAD
      for (const pathQ of [
        `/api/notes/${skill.id}`,
        `/api/notes/${encodeURIComponent("Skills/Brand")}`,
        `/api/notes/${skill.id}?lines=1-3`,
        `/api/notes/${skill.id}?find=${SKILL_SECRET}`,
        `/api/notes/${subSkill.id}`,
        `/api/notes/${skill.id}/attachments`,
        `/api/notes/${skill.id}/versions`,
        `/api/notes/${skill.id}/versions/0`,
        `/api/notes/${deletedSkill.id}/versions`,
        `/api/notes/${deletedSkill.id}/versions/0`,
        `/api/storage/${attRel}`,
      ]) {
        const r = await api(pathQ, memberTok);
        expect(r.status, `${label} REST ${pathQ}`).toBe(404);
        assertZeroSkillLeak(`${label} REST ${pathQ}`, await r.text());
      }

      const rHead = await api(`/api/notes/${skill.id}`, memberTok, { method: "HEAD" });
      expect(rHead.status).toBe(404);

      const rDeletedList = await api("/api/history/deleted", memberTok);
      expect(rDeletedList.status).toBe(404);

      // 17. REST search, near, expand_links (full & summary), graph, find-path, aggregate
      const rSearch = await api(`/api/notes?search=${SKILL_SECRET}&include_content=true`, memberTok);
      expect(rSearch.status).toBe(200);
      expect(await rSearch.json()).toEqual([]);

      const rNearSkill = await api(`/api/notes?near[note_id]=${skill.id}&near[depth]=2`, memberTok);
      expect(rNearSkill.status).toBe(404);

      const rNearA = await api(`/api/notes?near[note_id]=${noteA.id}&near[depth]=3&include_content=true`, memberTok);
      const rNearABody = await rNearA.json();
      expect(rNearABody.map((n: any) => n.id)).not.toContain(skill.id);
      expect(rNearABody.map((n: any) => n.id)).not.toContain(noteB.id);
      assertZeroSkillLeak(`${label} REST near A`, rNearABody);

      for (const mode of ["full", "summary"]) {
        const rExp = await api(`/api/notes/${noteA.id}?expand_links=true&expand_mode=${mode}&include_links=true`, memberTok);
        expect(rExp.status).toBe(200);
        const expBody = await rExp.json();
        expect(expBody.links).toEqual({ out: [], in: [] });
        assertZeroSkillLeak(`${label} REST expand_mode=${mode}`, expBody);
      }

      const rGraph = await api("/api/notes?format=graph", memberTok);
      assertZeroSkillLeak(`${label} REST graph`, await rGraph.text());

      const rPath = await api(`/api/find-path?source=${noteA.id}&target=${noteB.id}&max_depth=4`, memberTok);
      expect(await rPath.json()).toBeNull();

      const rAgg = await api("/api/notes?aggregate[op]=count", memberTok);
      expect((await rAgg.json())[0].value).toBe(3);

      // 18. REST POST /api/notes with if_exists: "ignore" on skill path -> 409 path_conflict
      const rIgnore = await api("/api/notes", memberTok, {
        method: "POST",
        body: JSON.stringify({ path: "Skills/Brand", content: "probe", if_exists: "ignore" }),
      });
      expect(rIgnore.status).toBe(409);
      assertZeroSkillLeak(`${label} REST if_exists=ignore`, await rIgnore.text());

      // 19. REST GET /api/vault?include_stats=true -> skills_withheld: true, counts exclude skills
      const rVault = await api("/api/vault?include_stats=true", memberTok);
      const rVaultBody: any = await rVault.json();
      expect(rVaultBody.skills_withheld).toBe(true);
      expect(rVaultBody.map.total_notes).toBe(3);
      expect(rVaultBody.stats.totalNotes).toBe(3);

      // 20. REST GET /api/export -> tar contains normal notes, ZERO skill notes/attachments/bytes, withheld header set
      const rExport = await api("/api/export", memberTok);
      expect(rExport.status).toBe(200);
      expect(rExport.headers.get("X-Parachute-Skills-Withheld")).toBe("true");
      const tarText = new TextDecoder("latin1").decode(await rExport.arrayBuffer());
      expect(tarText).toContain(NORMAL_TEXT);
      expect(tarText).not.toContain("Skills/Brand.md");
      expect(tarText).not.toContain("Skills/SubBrand.md");
      expect(tarText).not.toContain("skill-doc.txt");
      assertZeroSkillLeak(`${label} REST GET /api/export`, tarText);
    }
  });

  test("TOCTOU barrier: skill edit landing DURING read-attachment async disk read drops bytes and throws not_found", async () => {
    const store = getVaultStore(V);
    const skill = await store.createNote(SKILL_SECRET, {
      path: "Skills/Race",
      tags: ["parachute/skill"],
      metadata: { description: "Race test" },
      skillAuthority: "caller-may",
    });
    const att = await store.addAttachment(skill.id, "2026/race.txt", "text/plain", { size: ATT_SECRET.length }, { skillAuthority: "caller-may" });
    const pin = computeSkillsRev(store.db);

    // Build MCP tools with an attachmentBytes provider that simulates a concurrent owner skill edit
    // landing AFTER the initial noteVisible check and DURING the async disk read!
    const tools = generateMcpTools(store, {
      attachmentBytes: {
        provider: {
          async stat() {
            return { size: ATT_SECRET.length };
          },
          async readRange(_att, start, end) {
            // Concurrent owner edit lands mid-read!
            await store.updateNote(skill.id, { content: `${SKILL_SECRET} EDITED MID READ`, skillAuthority: "caller-may" });
            return new TextEncoder().encode(ATT_SECRET).subarray(start, end);
          },
        },
        noteVisible: async (n) => !skillsHiddenForPin(store.db, pin) || !(n.tags ?? []).includes("parachute/skill"),
      },
    });
    const readAtt = tools.find((t) => t.name === "read-attachment")!;

    let caught: any;
    try {
      await readAtt.execute({ attachment_id: att.id });
    } catch (e) {
      caught = e;
    }
    expect(caught?.error_type).toBe("not_found");
    assertZeroSkillLeak("TOCTOU read-attachment", caught?.message ?? caught);
  });

  test("TOCTOU barrier: MCP Skills extension immediately withholds vault skill if owner edits between list and read", async () => {
    const store = getVaultStore(V);
    const skill = await store.createNote(SKILL_SECRET, {
      path: "Skills/Live Edit",
      tags: ["parachute/skill"],
      metadata: { description: "Live edit skill" },
      skillAuthority: "caller-may",
    });
    const pin = computeSkillsRev(store.db);
    const auth: AuthResult = {
      permission: "read",
      scopes: [`vault:${V}:read`],
      legacyDerived: false,
      scoped_tags: null,
      vault_name: null,
      caller_jti: null,
      actor: "member-alice",
      via: "mcp",
      member: true,
      skills_pin: pin,
    };
    const tools = generateScopedMcpTools(V, auth);
    const source = vaultSkillSource({
      vaultName: V,
      projection: () => scopedProjection(V, auth),
      queryRecords: tools.find((t) => t.name === "query-records"),
      isWithheld: () => skillsHiddenForPin(store.db, auth.skills_pin),
    });

    // Before edit: list() sees live-edit
    const before = await source.list();
    expect(before.skills.map((s) => s.frontmatter.name)).toContain("live-edit");

    // Owner edits the skill
    await store.updateNote(skill.id, { content: `${SKILL_SECRET} v2`, skillAuthority: "caller-may" });

    // Even on the SAME cached source instance, read() and get() and list() immediately withhold!
    expect(await source.read("skill://vault/live-edit/SKILL.md")).toBeUndefined();
    expect(await source.get("skill://vault/live-edit/SKILL.md")).toBeUndefined();
    expect((await source.list()).skills.map((s) => s.frontmatter.name)).not.toContain("live-edit");
  });
});

describe("pinned history and brief (T-641 K2 review fixes)", () => {
  const UNREAD_EDIT = "UNREAD_OWNER_EDIT_Q7R4";

  const pinnedAuth = (pin: string): AuthResult => ({
    permission: "full",
    scopes: [`vault:${V}:read`, `vault:${V}:write`],
    legacyDerived: false,
    scoped_tags: null,
    vault_name: null,
    caller_jti: null,
    actor: "member-alice",
    via: "mcp",
    member: true,
    skills_pin: pin,
  });

  test("an edit the owner reverted stays out of history, though the live text matches the pin", async () => {
    const store = getVaultStore(V);
    const skill = await store.createNote("Approved rule text.", {
      path: "Skills/Rule",
      tags: ["parachute/skill"],
      metadata: { description: "a rule" },
      skillAuthority: "caller-may",
    });
    const plain = await store.createNote("A plain note.", { path: "Notes/Plain", skillAuthority: "caller-may" });
    await store.updateNote(plain.id, { content: "A plain note, edited.", skillAuthority: "caller-may" });
    const approved = computeSkillsRev(store.db);

    // The owner edits the rule, then puts it back: the revision is the approved one again.
    await store.updateNote(skill.id, { content: `Rule with ${UNREAD_EDIT}.`, skillAuthority: "caller-may" });
    await store.updateNote(skill.id, { content: "Approved rule text.", skillAuthority: "caller-may" });
    expect(computeSkillsRev(store.db)).toBe(approved);

    const token = await mintJwt({ permissions: { skills_pin: approved }, member: true });
    const live = await api(`/api/notes/${skill.id}`, token);
    expect(live.status).toBe(200);
    expect(await live.text()).toContain("Approved rule text.");

    const list = await api(`/api/notes/${skill.id}/versions`, token);
    const listText = await list.text();
    expect(list.status).toBe(200);
    expect(JSON.parse(listText)).toEqual({ versions: [], total: 0 });
    for (const ix of [0, 1]) {
      const one = await api(`/api/notes/${skill.id}/versions/${ix}`, token);
      expect(one.status).toBe(404);
      expect(await one.text()).not.toContain(UNREAD_EDIT);
    }

    const tools = generateScopedMcpTools(V, pinnedAuth(approved));
    const query = tools.find((t) => t.name === "query-notes")!;
    const mcpVersions: any = await query.execute({ versions: { note_id: skill.id } });
    expect(JSON.stringify(mcpVersions)).not.toContain(UNREAD_EDIT);
    expect(mcpVersions).toEqual({ versions: [], total: 0 });

    // Versions don't record types, so a pinned pass sees no history at all (as a grant doesn't); the owner still does.
    expect(await (await api(`/api/notes/${plain.id}/versions`, token)).json()).toEqual({ versions: [], total: 0 });
    const owner = await mintJwt({ scopes: [`vault:${V}:read`, `vault:${V}:write`, `vault:${V}:admin`] });
    expect(((await (await api(`/api/notes/${plain.id}/versions`, owner)).json()) as any).total).toBeGreaterThan(0);
  });

  test("a connection whose skills are withheld is not told to list and follow them", async () => {
    const store = getVaultStore(V);
    await store.createNote("Rule body.", {
      path: "Skills/Rule",
      tags: ["parachute/skill"],
      metadata: { description: "a rule" },
      skillAuthority: "caller-may",
    });
    const rev = computeSkillsRev(store.db);
    const { getServerInstruction } = await import("./mcp-tools.ts");
    expect(await getServerInstruction(V, pinnedAuth(rev))).toContain("## Skills");
    expect(await getServerInstruction(V, pinnedAuth("none"))).not.toContain("## Skills");
  });

  test("doctor under a withheld pin with no tag limit leaves skill records out", async () => {
    const store = getVaultStore(V);
    const FIELD = "rulefield_k2x7";
    for (const [i, v] of [["a", "text"], ["b", 7]] as const) {
      await store.createNote(`Rule ${i}.`, {
        path: `Skills/R${i}`,
        tags: ["parachute/skill"],
        metadata: { description: "a rule", [FIELD]: v },
        skillAuthority: "caller-may",
      });
    }
    const owner = await mintJwt({ scopes: [`vault:${V}:read`, `vault:${V}:write`, `vault:${V}:admin`] });
    const none = await mintJwt({ permissions: { skills_pin: "none" }, member: true });
    expect(await (await api("/api/doctor", owner)).text()).toContain(FIELD);
    const pinnedRest = await api("/api/doctor", none);
    expect(pinnedRest.status).toBe(200);
    expect(await pinnedRest.text()).not.toContain(FIELD);
    const tools = generateScopedMcpTools(V, pinnedAuth("none"));
    const mcpReport = await tools.find((t) => t.name === "doctor")!.execute({});
    expect(JSON.stringify(mcpReport)).not.toContain(FIELD);
  });

  test("an upsert onto a skill's path counts as a skill write and answers with skills_rev_after", async () => {
    const store = getVaultStore(V);
    await store.createNote("Old rule.", { path: "Skills/Style", tags: ["parachute/skill"], metadata: { description: "style" }, skillAuthority: "caller-may" });
    const before = computeSkillsRev(store.db);
    const admin: AuthResult = { ...pinnedAuth("none"), scopes: [`vault:${V}:read`, `vault:${V}:write`, `vault:${V}:admin`], member: false, skills_pin: null };
    const tools = generateScopedMcpTools(V, admin);
    const out: any = await tools.find((t) => t.name === "create-note")!.execute({ path: "Skills/Style", content: "New rule.", if_exists: "replace" });
    expect(out.skills_rev_after).toBe(computeSkillsRev(store.db));
    expect(out.skills_rev_after).not.toBe(before);
  });

  test("one tag's detail doesn't count skills a pin withholds", async () => {
    const store = getVaultStore(V);
    for (const i of [1, 2, 3]) {
      await store.createNote(`Rule ${i}.`, { path: `Skills/C${i}`, tags: ["parachute/skill"], metadata: { description: "r" }, skillAuthority: "caller-may" });
    }
    const none = await mintJwt({ permissions: { skills_pin: "none" }, member: true });
    for (const path of ["/api/types?name=parachute%2Fskill", "/api/types/parachute%2Fskill"]) {
      const body: any = await (await api(path, none)).json();
      expect(body.count, `${path} ${JSON.stringify(body)}`).toBe(0);
      expect(body.expanded_count, path).toBe(0);
    }
    const tools = generateScopedMcpTools(V, pinnedAuth("none"));
    const detail: any = await tools.find((t) => t.name === "list-tags")!.execute({ tag: "parachute/skill" });
    expect(detail.count).toBe(0);
  });
});
