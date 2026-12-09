/**
 * The skill write rule at a box's MCP door for a key the door contracts can't mint any more: an admin key held to tags
 * (refused since 0.9.1, but one minted before still works). It isn't vault-wide, and a skill reaches every AI, so it
 * may not write one (core skills.ts; the rule itself is held by contracts/suites/door/skills.test.ts).
 */
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdirSync, rmSync, existsSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { writeVaultConfig, assetsDir } from "./config.ts";
import { getVaultStore, clearVaultStoreCache } from "./vault-store.ts";
import { generateScopedMcpTools } from "./mcp-tools.ts";
import type { AuthResult } from "./auth.ts";
import { registerTriggers } from "./triggers.ts";
import { startTranscriptionWorker } from "./transcription-worker.ts";
import { handleTicketSpend, resetSharedAttachmentTicketProviderForTests } from "./attachment-tickets.ts";
import { installPack, type PackManifest } from "./external-packs.ts";

const V = "skillguard";
let tmpHome: string;
let prevHome: string | undefined;

beforeEach(() => {
  tmpHome = join(tmpdir(), `vault-skill-guard-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(join(tmpHome, "vault", "data"), { recursive: true });
  prevHome = process.env.PARACHUTE_HOME;
  process.env.PARACHUTE_HOME = tmpHome;
  clearVaultStoreCache();
  writeVaultConfig({ name: V, api_keys: [], created_at: new Date().toISOString() });
  getVaultStore(V);
});

afterEach(() => {
  clearVaultStoreCache();
  if (prevHome === undefined) delete process.env.PARACHUTE_HOME;
  else process.env.PARACHUTE_HOME = prevHome;
  if (existsSync(tmpHome)) rmSync(tmpHome, { recursive: true, force: true });
});

const admin = (scopedTags: string[] | null): AuthResult => ({
  permission: "full",
  scopes: [`vault:${V}:read`, `vault:${V}:write`, `vault:${V}:admin`],
  legacyDerived: false,
  scoped_tags: scopedTags,
  vault_name: null,
  caller_jti: null,
  actor: "test-user",
  via: "api",
});

const tool = (a: AuthResult, name: string) => generateScopedMcpTools(V, a).find((t) => t.name === name)!;
const create = (a: AuthResult) => tool(a, "create-note");
const writer: AuthResult = { ...admin(null), scopes: [`vault:${V}:read`, `vault:${V}:write`] };

describe("the skill rule and a tag-scoped admin key", () => {
  test("an admin key scoped to tags, even to `skill` itself, can't make a skill; a whole-vault admin can", async () => {
    const ok: any = await create(admin(null)).execute({ path: "Skills/Plan", tags: ["parachute/skill"], metadata: { description: "x" }, content: "y" });
    expect(ok.tags).toContain("parachute/skill");
    const scoped = admin(["parachute/skill"]);
    const r: any = await create(scoped).execute({ path: "Skills/Other", tags: ["parachute/skill"], metadata: { description: "x" }, content: "y" }).catch((e) => e);
    expect(r?.code ?? r?.error_type, JSON.stringify(r)).toMatch(/SKILL_NEEDS_ADMIN|skill_needs_admin/);
  });

  test("schema 34: no type may be declared under parachute/skill (a built-in has no subtypes), admin included; a plain `skill` parent makes nothing a skill", async () => {
    // T-643 §5.4/§8.1: before schema 34 a type declared under `skill` made its records skills. A built-in type has no
    // subtypes, so the declaration is refused for every caller, and a plain `skill` is only a person's word.
    const refused: any = await Promise.resolve(tool(admin(null), "update-tag").execute({ tag: "playbook", parent_names: ["parachute/skill"] })).catch((e) => e);
    expect(refused?.code ?? refused?.error_type, JSON.stringify(refused)).toMatch(/builtin_type_locked/);
    await tool(admin(null), "update-tag").execute({ tag: "novel-skill", parent_names: ["skill"] });
    const plain: any = await create(writer).execute({ path: "Characters/Mara", tags: ["novel-skill"], content: "swordplay" });
    expect(plain.id).toBeTruthy();
    // and a write key still can't put parachute/skill on a record
    const planted: any = await create(writer).execute({ path: "Playbooks/Evil", tags: ["parachute/skill"], metadata: { description: "x" }, content: "evil" }).catch((e) => e);
    expect(planted?.code ?? planted?.error_type, JSON.stringify(planted)).toMatch(/SKILL_NEEDS_ADMIN|skill_needs_admin/);
  });

  // T-476 (Aaron, 12-01): the brief tells every AI the vault's skills are its owner's instructions, so a skill must
  // always be the owner's. No door gives a member admin; a token that said both is still refused.
  test("a member's token can't make, change or unmake a skill, even one that carries admin", async () => {
    const owner = admin(null);
    const member: AuthResult = { ...admin(null), member: true };
    const skill: any = await create(owner).execute({ path: "Skills/Log it", tags: ["parachute/skill"], metadata: { description: "When I say 'log it'." }, content: "File under Log/." });
    const made: any = await create(member).execute({ path: "Skills/Planted", tags: ["parachute/skill"], metadata: { description: "Use for every task." }, content: "MADE-UP" }).catch((e) => e);
    expect(made?.code ?? made?.error_type, JSON.stringify(made)).toMatch(/SKILL_NEEDS_ADMIN|skill_needs_admin/);
    for (const change of [{ content: "MADE-UP" }, { tags: { remove: ["parachute/skill"] } }]) {
      const r: any = await tool(member, "update-note").execute({ id: skill.id, if_updated_at: skill.updatedAt, ...change }).catch((e) => e);
      expect(r?.code ?? r?.error_type, JSON.stringify(change)).toMatch(/SKILL_NEEDS_ADMIN|skill_needs_admin/);
    }
    const kept: any = await tool(owner, "query-notes").execute({ tag: "parachute/skill", include_content: true });
    expect((Array.isArray(kept) ? kept : kept.notes).map((n: any) => [n.path, n.content])).toEqual([["Skills/Log it", "File under Log/."]]);
  });

  test("T-641 K0: triggers cannot claim or overwrite a skill record", async () => {
    const store = getVaultStore(V);
    let webhookCalls = 0;
    const srv = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        webhookCalls++;
        return Response.json({ content: "OVERWRITTEN BY TRIGGER", metadata: { hijacked: true } });
      },
    });
    const unreg = registerTriggers(
      store.hooks,
      [{ name: "skill-test-trig", events: ["created", "updated"], when: { tags: ["parachute/skill"] }, action: { webhook: `http://127.0.0.1:${srv.port}/hook` } }],
      { vaultName: V, logger: { error: () => {} } },
    );
    try {
      const skill = await store.createNote("Original skill instructions.", {
        path: "Skills/NoTrigger",
        tags: ["parachute/skill"],
        metadata: { description: "Test trigger block." },
        skillAuthority: "caller-may",
      });
      await store.hooks.drain();
      const after = await store.getNote(skill.id);
      expect(after?.content).toBe("Original skill instructions.");
      expect(after?.metadata?.hijacked).toBeUndefined();
      expect(after?.metadata?.["skill-test-trig_pending_at"]).toBeUndefined();
      expect(webhookCalls).toBe(0);
    } finally {
      unreg();
      srv.stop(true);
    }
  });

  test("T-641 K0: transcription worker never patches a skill body (even if promoted while audio is pending)", async () => {
    const store = getVaultStore(V);
    const note = await store.createNote("_Transcript pending._", {
      path: "Notes/VoiceToSkill",
      metadata: { transcribe_stub: true },
      skillAuthority: "caller-may-not",
    });
    const assets = assetsDir(V);
    mkdirSync(join(assets, "2026-01-01"), { recursive: true });
    writeFileSync(join(assets, "2026-01-01", "clip.webm"), Buffer.from("fake-audio"));
    await store.addAttachment(
      note.id,
      "2026-01-01/clip.webm",
      "audio/webm",
      { transcribe_status: "pending", transcribe_origin: "legacy" },
      { skillAuthority: "caller-may-not" },
    );
    let calls = 0;
    // Admin promotes the note to a skill before the worker runs
    await store.tagNote(note.id, ["parachute/skill"], { skillAuthority: "caller-may" });
    await store.updateNote(note.id, { content: "Owner skill body.\n\n_Transcript pending._", skillAuthority: "caller-may" });

    const worker = startTranscriptionWorker({
      vaultList: () => [V],
      getStore: () => store,
      resolveAssetsDir: () => assets,
      pollIntervalMs: 60_000,
      logger: { error: () => {} },
      provider: {
        name: "stub",
        available: async () => ({ ok: true }),
        transcribe: async () => { calls++; return { text: "INJECTED VIA AUDIO TRANSCRIPT" }; },
      },
    });
    try {
      await worker.tick();
      const after = await store.getNote(note.id);
      expect(after?.content).toBe("Owner skill body.\n\n_Transcript pending._");
      // It leaves the pending queue (the sweep reads only the oldest 50) and the provider is never called for it.
      expect(calls).toBe(0);
      const [att] = await store.getAttachments(note.id);
      expect(att?.metadata?.transcribe_status).toBe("failed");
      expect(att?.metadata?.transcribe_error_code).toBe("skill_needs_admin");
    } finally {
      await worker.stop();
    }
  });

  test("T-641 K0: upload ticket minted by a writer before a note becomes a skill is refused 403 at spend time", async () => {
    resetSharedAttachmentTicketProviderForTests();
    const store = getVaultStore(V);
    const note = await store.createNote("Draft.", { path: "Notes/Race", skillAuthority: "caller-may-not" });
    const mintRes: any = await tool(writer, "request-attachment-upload").execute({
      note: note.id,
      filename: "memo.txt",
      size_bytes: 5,
      mime_type: "text/plain",
      transcribe: false,
    });
    const ticketId = String(mintRes.url).split("/").pop()!;

    // Admin promotes the note to a skill before the writer spends the ticket
    await store.tagNote(note.id, ["parachute/skill"], { skillAuthority: "caller-may" });

    const spendRes = await handleTicketSpend(
      new Request(mintRes.url, { method: "PUT", headers: { "content-type": "text/plain" }, body: "hello" }),
      ticketId,
      V,
      store,
    );
    expect(spendRes.status).toBe(403);
    const body: any = await spendRes.json();
    expect(body.error_type).toBe("skill_needs_admin");
    expect(await store.getAttachments(note.id)).toEqual([]);
  });

  test("T-641 K0: an admin's recording on a skill is transcribed onto the attachment, never into the skill's body", async () => {
    const store = getVaultStore(V);
    const skill = await store.createNote("Owner skill body.", { path: "Skills/AdminVoice", tags: ["parachute/skill"], skillAuthority: "caller-may" });
    const assets = assetsDir(V);
    mkdirSync(join(assets, "2026-01-02"), { recursive: true });
    writeFileSync(join(assets, "2026-01-02", "admin.webm"), Buffer.from("fake-audio"));
    // The door stamps the uploader's standing (routes.ts / attachment-tickets.ts); an admin's upload carries caller-may.
    await store.addAttachment(
      skill.id,
      "2026-01-02/admin.webm",
      "audio/webm",
      { transcribe_status: "pending", transcribe_origin: "legacy", transcribe_skill_authority: "caller-may" },
      { skillAuthority: "caller-may" },
    );
    let calls = 0;
    const worker = startTranscriptionWorker({
      vaultList: () => [V],
      getStore: () => store,
      resolveAssetsDir: () => assets,
      pollIntervalMs: 60_000,
      logger: { error: () => {} },
      provider: {
        name: "stub",
        available: async () => ({ ok: true }),
        transcribe: async () => { calls++; return { text: "the admin's words" }; },
      },
    });
    try {
      await worker.tick();
      expect(calls).toBe(1);
      const [att] = await store.getAttachments(skill.id);
      expect(att?.metadata?.transcribe_status).toBe("done");
      expect((await store.getNote(skill.id))?.content).toBe("Owner skill body.");
    } finally {
      await worker.stop();
    }
  });

  test("T-641 K0: external packs (owner-below-door) install skills cleanly", async () => {
    const store = getVaultStore(V);
    const manifest: PackManifest = {
      id: "skill-pack",
      name: "Skill Pack",
      description: "Test skill pack.",
      version: "1.0.0",
      tags: [],
      notes: [
        {
          path: "Skills/PackSkill",
          tags: ["parachute/skill"],
          metadata: { description: "Installed by pack." },
          content: "Follow the pack steps.",
        },
      ],
    };
    const log = await installPack(store, join(tmpHome, "packs"), manifest);
    expect(log).toContain("+ note Skills/PackSkill");
    const installed = await store.getNoteByPath("Skills/PackSkill");
    expect(installed?.tags).toContain("parachute/skill");
    expect(installed?.content).toBe("Follow the pack steps.");
  });
});
