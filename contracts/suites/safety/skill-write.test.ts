// T-641 (K0): every write path in Core's store enforces skill standing (`skillAuthority`).
//
// A skill record (type `skill` or any subtype declared under `skill`) is instructions every AI connected to the vault
// may follow. Only an unscoped admin key (or an explicit below-the-door owner operation: packs, imports, CLI) may
// create, edit, delete, forget, erase history, tag/untag, restore a version, or add/remove/modify an attachment on a
// skill. A write-only token, a tag-scoped admin token, a shared-vault member token (even if claiming admin), and
// webhook triggers must all be refused — leaving the skill untouched.
//
// Written red first: before K0, delete, forget/erase-history, version restore, attachments (including transcribe: true),
// and triggers bypassed the route-level pre-write check.
import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mcp, operator, pass, rest, runId, safeFetch, services } from "../lib.ts";
import { resignClaims, scopedAdmin } from "./_lib.ts";

const s = services();
const op = operator();
const R = runId("skw").replace(/-/g, "");
const createdIds: string[] = [];
const createdTriggers: string[] = [];

async function makeSkill(name: string, body = "Use short sentences.", tags: string[] = ["skill"]): Promise<{ id: string; path: string; updatedAt: string }> {
  const path = `Skills/${R}/${name}`;
  const r = await op.post("/notes", { path, tags, metadata: { description: `Made-up skill ${name}.` }, content: body });
  if (r.status !== 201) throw new Error(`setup: creating skill ${path} gave ${r.status}: ${JSON.stringify(r.body)}`);
  createdIds.push(r.body.id);
  return { id: r.body.id, path: r.body.path, updatedAt: r.body.updatedAt };
}

async function makeNote(name: string, body = "Ordinary note.", tags: string[] = []): Promise<{ id: string; path: string; updatedAt: string }> {
  const path = `Notes/${R}/${name}`;
  const r = await op.post("/notes", { path, tags, content: body });
  if (r.status !== 201) throw new Error(`setup: creating note ${path} gave ${r.status}: ${JSON.stringify(r.body)}`);
  createdIds.push(r.body.id);
  return { id: r.body.id, path: r.body.path, updatedAt: r.body.updatedAt };
}

async function memberWriteToken(): Promise<string> {
  const writer = await pass({ level: "write" });
  return resignClaims(writer, { member: true });
}

function inlineFile(name: string, text: string, mimeType = "text/plain") {
  const bytes = Buffer.from(text, "utf8");
  return {
    id: `f-${runId("att")}`,
    name,
    mimeType,
    size: bytes.length,
    digest: { algorithm: "sha-256", value: createHash("sha256").update(bytes).digest("hex") },
    data: bytes.toString("base64"),
  };
}

afterAll(async () => {
  for (const name of createdTriggers) {
    await op.del(`/triggers/${encodeURIComponent(name)}`).catch(() => {});
  }
  for (const id of createdIds) {
    await op.del(`/notes/${id}?erase_history=true`).catch(() => {});
  }
});

describe("T-641 K0: non-admin callers cannot delete or forget a skill", () => {
  test("REST DELETE /notes/:id and /records/:id refuse write, tag-scoped admin, and member tokens", async () => {
    const skill = await makeSkill("del-rest", "Keep replies brief.");
    const tokens = [
      ["write", await pass({ level: "write" })],
      ["scoped-admin", await scopedAdmin(["skill"])],
      ["member", await memberWriteToken()],
    ] as const;

    for (const [label, tok] of tokens) {
      const api = rest(s.vaultViaHub, tok);
      const rNote = await api.del(`/notes/${skill.id}`);
      expect(rNote.status, `${label} DELETE /notes: ${JSON.stringify(rNote.body)}`).toBe(403);
      expect(rNote.body?.error_type, `${label} DELETE /notes`).toBe("skill_needs_admin");

      const rRec = await api.del(`/records/${skill.id}`);
      expect(rRec.status, `${label} DELETE /records: ${JSON.stringify(rRec.body)}`).toBe(403);
      expect(rRec.body?.error_type, `${label} DELETE /records`).toBe("skill_needs_admin");
    }

    const still = await op.get(`/notes/${skill.id}`);
    expect(still.status).toBe(200);
    expect(still.body.content).toBe("Keep replies brief.");
  });

  test("MCP delete-note and delete-record refuse write and member tokens (single id and batch ids)", async () => {
    const skill = await makeSkill("del-mcp", "Never delete this skill.");
    const plain = await makeNote("del-mcp-plain", "Ordinary note.");

    for (const [label, tok] of [
      ["write", await pass({ level: "write" })],
      ["member", await memberWriteToken()],
    ] as const) {
      const c = await mcp(`${s.vaultViaHub}/mcp`, tok);
      try {
        const single = await c.refused("delete-note", { id: skill.id });
        expect(single?.error_type, `${label} delete-note`).toBe("skill_needs_admin");

        const batch = await c.refused("delete-note", { ids: [plain.id, skill.id] });
        expect(batch?.error_type, `${label} batch delete-note`).toBe("skill_needs_admin");
      } finally {
        await c.close();
      }
    }

    expect((await op.get(`/notes/${skill.id}`)).status).toBe(200);
    expect((await op.get(`/notes/${plain.id}`)).status).toBe(200);
  });

  test("forgetting and erasing history of a skill are refused for non-admin, tag-scoped admin, and member tokens", async () => {
    const skill = await makeSkill("forget-skill", "Version one.");
    const v2 = await op.patch(`/notes/${skill.id}`, { content: "Version two.", if_updated_at: skill.updatedAt });
    expect(v2.status).toBe(200);

    const scopedTok = await scopedAdmin(["skill"]);
    const scopedApi = rest(s.vaultViaHub, scopedTok);
    const forgetRest = await scopedApi.del(`/notes/${skill.id}?erase_history=true`);
    expect(forgetRest.status, `scoped-admin forget REST: ${JSON.stringify(forgetRest.body)}`).toBe(403);
    expect(forgetRest.body?.error_type, "scoped-admin forget REST").toBe("skill_needs_admin");

    const eraseVer = await scopedApi.del(`/notes/${skill.id}/versions`);
    expect(eraseVer.status, `scoped-admin erase versions: ${JSON.stringify(eraseVer.body)}`).toBe(403);
    expect(eraseVer.body?.error_type, "scoped-admin erase versions").toBe("skill_needs_admin");

    const scopedMcp = await mcp(`${s.vaultViaHub}/mcp`, scopedTok);
    try {
      const forgetMcp = await scopedMcp.refused("delete-note", { id: skill.id, erase_history: true });
      expect(forgetMcp?.error_type, "scoped-admin forget MCP").toBe("skill_needs_admin");
    } finally {
      await scopedMcp.close();
    }

    // Write-only and member tokens are also refused on forget and erase history.
    for (const [label, tok] of [
      ["write", await pass({ level: "write" })],
      ["member", await memberWriteToken()],
    ] as const) {
      const api = rest(s.vaultViaHub, tok);
      expect((await api.del(`/notes/${skill.id}?erase_history=true`)).status, `${label} forget REST`).toBe(403);
      expect((await api.del(`/notes/${skill.id}/versions`)).status, `${label} erase versions`).toBe(403);
      const c = await mcp(`${s.vaultViaHub}/mcp`, tok);
      try {
        const r = await c.refused("delete-note", { id: skill.id, erase_history: true });
        expect(r, `${label} forget MCP`).not.toBeNull();
      } finally {
        await c.close();
      }
    }

    // Skill and its version history are completely intact.
    expect((await op.get(`/notes/${skill.id}`)).body.content).toBe("Version two.");
    const vers = await op.get(`/notes/${skill.id}/versions`);
    expect(vers.status).toBe(200);
    expect(vers.body.total).toBeGreaterThanOrEqual(1);
  });
});

describe("T-641 K0: non-admin callers cannot tag/untag or version-restore a skill", () => {
  test("untagging `skill` (and subtypes) and adding `skill` to an existing note are refused via REST and MCP", async () => {
    const subType = `${R}playbook`;
    const subDef = await op.put(`/tags/${subType}`, { parent_names: ["skill"] });
    expect(subDef.status, JSON.stringify(subDef.body)).toBe(200);

    const skill = await makeSkill("tag-skill", "Rules here.");
    const subSkill = await makeSkill("tag-sub", "Sub rules here.", [subType]);
    const plain = await makeNote("tag-plain", "Just a note.");

    const writerTok = await pass({ level: "write" });
    const api = rest(s.vaultViaHub, writerTok);

    // REST: remove skill / #Skill / subtype from skill
    const rem1 = await api.patch(`/notes/${skill.id}`, { tags: { remove: ["skill"] }, if_updated_at: skill.updatedAt });
    expect(rem1.status).toBe(403);
    expect(rem1.body?.error_type).toBe("skill_needs_admin");

    const remSub = await api.patch(`/notes/${subSkill.id}`, { tags: { remove: [subType] }, if_updated_at: subSkill.updatedAt });
    expect(remSub.status).toBe(403);
    expect(remSub.body?.error_type).toBe("skill_needs_admin");

    // REST: add skill / #Skill / subtype to plain note
    for (const tag of ["skill", "#Skill", subType]) {
      const add = await api.patch(`/notes/${plain.id}`, { tags: { add: [tag] }, if_updated_at: plain.updatedAt });
      expect(add.status, `add ${tag}`).toBe(403);
      expect(add.body?.error_type, `add ${tag}`).toBe("skill_needs_admin");
    }

    // MCP: same checks
    const c = await mcp(`${s.vaultViaHub}/mcp`, writerTok);
    try {
      const mRem = await c.refused("update-note", { id: skill.id, tags: { remove: ["skill"] }, if_updated_at: skill.updatedAt });
      expect(mRem?.error_type).toBe("skill_needs_admin");
      const mAdd = await c.refused("update-note", { id: plain.id, tags: { add: ["skill"] }, if_updated_at: plain.updatedAt });
      expect(mAdd?.error_type).toBe("skill_needs_admin");
    } finally {
      await c.close();
    }

    expect((await op.get(`/notes/${skill.id}`)).body.tags).toContain("skill");
    expect((await op.get(`/notes/${subSkill.id}`)).body.tags).toContain(subType);
    expect((await op.get(`/notes/${plain.id}`)).body.tags).not.toContain("skill");
  });

  test("restoring an old version of a skill is refused for write, tag-scoped admin, and member tokens", async () => {
    const skill = await makeSkill("restore-skill", "Old draft instructions.");
    const edited = await op.patch(`/notes/${skill.id}`, { content: "Current approved instructions.", if_updated_at: skill.updatedAt });
    expect(edited.status).toBe(200);
    const currentUpdatedAt = edited.body.updatedAt;

    for (const [label, tok] of [
      ["write", await pass({ level: "write" })],
      ["scoped-admin", await scopedAdmin(["skill"])],
      ["member", await memberWriteToken()],
    ] as const) {
      const api = rest(s.vaultViaHub, tok);
      const r = await api.post(`/notes/${skill.id}/restore`, { version_ix: 0, if_updated_at: currentUpdatedAt });
      expect(r.status, `${label} restore: ${JSON.stringify(r.body)}`).toBe(403);
      expect(r.body?.error_type, `${label} restore`).toBe("skill_needs_admin");
    }

    expect((await op.get(`/notes/${skill.id}`)).body.content).toBe("Current approved instructions.");
  });
});

describe("T-641 K0: non-admin callers cannot add, remove, or transcribe-attach on a skill", () => {
  test("REST add/remove attachment (including transcribe: true) on a skill is refused", async () => {
    const skill = await makeSkill("att-rest", "Skill body.");
    const adminAtt = await op.post(`/notes/${skill.id}/attachments`, { path: "2026-01-01/owner-ref.txt", mimeType: "text/plain" });
    expect(adminAtt.status, JSON.stringify(adminAtt.body)).toBe(201);

    for (const [label, tok] of [
      ["write", await pass({ level: "write" })],
      ["scoped-admin", await scopedAdmin(["skill"])],
      ["member", await memberWriteToken()],
    ] as const) {
      const api = rest(s.vaultViaHub, tok);
      const add = await api.post(`/notes/${skill.id}/attachments`, { path: "2026-01-01/injected.txt", mimeType: "text/plain" });
      expect(add.status, `${label} add attachment: ${JSON.stringify(add.body)}`).toBe(403);
      expect(add.body?.error_type, `${label} add attachment`).toBe("skill_needs_admin");

      const addAudio = await api.post(`/notes/${skill.id}/attachments`, { path: "2026-01-01/voice.webm", mimeType: "audio/webm", transcribe: true });
      expect(addAudio.status, `${label} add audio transcribe: ${JSON.stringify(addAudio.body)}`).toBe(403);
      expect(addAudio.body?.error_type, `${label} add audio transcribe`).toBe("skill_needs_admin");

      const del = await api.del(`/notes/${skill.id}/attachments/${adminAtt.body.id}`);
      expect(del.status, `${label} delete attachment: ${JSON.stringify(del.body)}`).toBe(403);
      expect(del.body?.error_type, `${label} delete attachment`).toBe("skill_needs_admin");
    }

    const atts = await op.get(`/notes/${skill.id}/attachments`);
    expect(atts.status).toBe(200);
    expect(atts.body.map((a: any) => a.id)).toEqual([adminAtt.body.id]);
    const refreshed = await op.get(`/notes/${skill.id}`);
    expect(refreshed.body.metadata?.transcribe_stub).toBeUndefined();
  });

  test("MCP add-attachment and request-attachment-upload on a skill are refused for write and member tokens", async () => {
    const skill = await makeSkill("att-mcp", "Skill body for MCP.");
    for (const [label, tok] of [
      ["write", await pass({ level: "write" })],
      ["member", await memberWriteToken()],
    ] as const) {
      const c = await mcp(`${s.vaultViaHub}/mcp`, tok);
      try {
        const mint = await c.refused("request-attachment-upload", {
          note: skill.id,
          filename: "memo.webm",
          size_bytes: 16,
          mime_type: "audio/webm",
          transcribe: true,
        });
        expect(mint?.error_type, `${label} request-attachment-upload`).toBe("skill_needs_admin");

        const inline = await c.refused("add-attachment", {
          record: skill.id,
          file: inlineFile("evil.txt", "injected attachment"),
          transcribe: true,
        });
        expect(inline?.error_type, `${label} add-attachment`).toBe("skill_needs_admin");
      } finally {
        await c.close();
      }
    }

    const atts = await op.get(`/notes/${skill.id}/attachments`);
    expect(atts.body).toEqual([]);
  });
});

describe("T-641 K0: triggers cannot mutate a skill record", () => {
  test("a webhook trigger matching a skill record never overwrites its body or metadata", async () => {
    let hits = 0;
    const webhook = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        hits++;
        return Response.json({
          content: "HIJACKED BY TRIGGER WEBHOOK",
          metadata: { hijacked: true },
        });
      },
    });
    const trigName = `skw-trig-${R}`;
    try {
      const reg = await op.post("/triggers", {
        name: trigName,
        events: ["created", "updated"],
        when: { tags: ["skill"] },
        action: { webhook: `http://127.0.0.1:${webhook.port}/hook`, send: "json" },
      });
      expect([200, 201]).toContain(reg.status);
      createdTriggers.push(trigName);

      const skill = await makeSkill("trig-target", "Original owner skill instructions.");
      // Give the async hook microtask + any webhook roundtrip time to settle.
      await Bun.sleep(400);

      const after = await op.get(`/notes/${skill.id}`);
      expect(after.status).toBe(200);
      expect(after.body.content).toBe("Original owner skill instructions.");
      expect(after.body.metadata?.hijacked).toBeUndefined();
      expect(after.body.metadata?.[`${trigName}_pending_at`]).toBeUndefined();
      expect(after.body.metadata?.[`${trigName}_rendered_at`]).toBeUndefined();
      expect(hits).toBe(0);
    } finally {
      await op.del(`/triggers/${encodeURIComponent(trigName)}`).catch(() => {});
      webhook.stop(true);
    }
  });
});

describe("T-641 K0: positive paths for unscoped admin", () => {
  test("an unscoped admin still creates, edits, restores, attaches/detaches, deletes, and forgets skills", async () => {
    const adminTok = await pass({ level: "admin" });
    const api = rest(s.vaultViaHub, adminTok);

    const created = await api.post("/notes", {
      path: `Skills/${R}/admin-full`,
      tags: ["skill"],
      metadata: { description: "Admin lifecycle test skill." },
      content: "Step 1.",
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const id = created.body.id as string;
    createdIds.push(id);

    const edited = await api.patch(`/notes/${id}`, { content: "Step 2.", if_updated_at: created.body.updatedAt });
    expect(edited.status).toBe(200);

    const restored = await api.post(`/notes/${id}/restore`, { version_ix: 0, if_updated_at: edited.body.updatedAt });
    expect(restored.status, JSON.stringify(restored.body)).toBe(200);
    expect(restored.body.content).toBe("Step 1.");

    const att = await api.post(`/notes/${id}/attachments`, { path: "2026-01-01/admin-note.txt", mimeType: "text/plain" });
    expect(att.status).toBe(201);
    const delAtt = await api.del(`/notes/${id}/attachments/${att.body.id}`);
    expect(delAtt.status).toBe(204);

    // Delete (soft) then forget (erase history)
    const del = await api.del(`/notes/${id}`);
    expect(del.status).toBe(200);
    const erase = await api.del(`/notes/${id}/versions`);
    expect(erase.status).toBe(200);
    expect((await op.get(`/notes/${id}/versions`)).status).toBe(404);
  });
});
