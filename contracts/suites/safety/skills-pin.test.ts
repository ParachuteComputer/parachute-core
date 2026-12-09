// T-641 (K2): a shared vault's working rules (its skills) reach a member's AI only at the revision the member read.
//
// `GET /api/skills` gives one snapshot `{ rev, skills }`. A pass carrying `permissions.skills_pin` sees the vault's
// skills only while the live revision equals the pin; with `"none"`, or once the owner changes a skill, every skill
// is withheld on every surface, and no skill text comes back. An owner's write may carry `if_skills_rev`, and is
// refused (409 `skills_changed`) when the skills changed since that read.
//
// Written red first: before K2 the vault refused a pass with `skills_pin` as an unknown permission key, had no
// `/api/skills`, and ignored `if_skills_rev`.
import { afterAll, describe, expect, test } from "bun:test";
import { mcp, operator, rest, runId, services } from "../lib.ts";
import { mintToken } from "../../harness/services.ts";

const s = services();
const op = operator();
const R = runId("pin").replace(/-/g, "");
const SECRET = `MADE_UP_RULE_${R}`;
const CHANGED = `MADE_UP_CHANGE_${R}`;
const createdIds: string[] = [];

async function pinned(pin: string): Promise<string> {
  return mintToken(s, {
    scope: `vault:${s.vaultName}:read vault:${s.vaultName}:write`,
    permissions: { skills_pin: pin },
    label: "contracts-skills-pin",
  });
}

afterAll(async () => {
  for (const id of createdIds) await op.del(`/notes/${id}?erase_history=true`).catch(() => {});
});

describe("T-641 K2: skills reach a pinned pass only at the pinned revision", () => {
  test("a matching pin reads the rule; \"none\" and a stale pin read no skill text anywhere", async () => {
    const made = await op.post("/notes", {
      path: `Skills/${R}/rule`,
      tags: ["parachute/skill"],
      metadata: { description: `Made-up rule ${R}.` },
      content: `Answer in one line. ${SECRET}`,
    });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    createdIds.push(made.body.id);
    const plain = await op.post("/notes", { path: `Notes/${R}/plain`, content: `A plain note ${R}.` });
    expect(plain.status).toBe(201);
    createdIds.push(plain.body.id);

    const snap = await op.get("/skills");
    expect(snap.status).toBe(200);
    expect(snap.body.rev).toMatch(/^[0-9a-f]{64}$/);
    const mine = snap.body.skills.find((k: any) => k.id === made.body.id);
    expect(mine?.body).toContain(SECRET);
    expect(mine?.hash).toMatch(/^[0-9a-f]{64}$/);

    // At the pinned revision the rule is there, over REST and MCP.
    const atRev = await pinned(snap.body.rev);
    const restAt = rest(s.vaultViaHub, atRev);
    expect((await restAt.get(`/notes/${made.body.id}`)).status).toBe(200);
    expect((await restAt.get("/skills")).body.rev).toBe(snap.body.rev);

    // The owner changes the rule: the pin is stale, and so is a write that read the old revision.
    const stale = await op.patch(`/notes/${made.body.id}`, { content: `Answer in two lines. ${CHANGED}`, force: true, if_skills_rev: snap.body.rev });
    expect(stale.status, JSON.stringify(stale.body)).toBe(200);
    expect(stale.body.skills_rev_after).toMatch(/^[0-9a-f]{64}$/);
    expect(stale.body.skills_rev_after).not.toBe(snap.body.rev);
    const lost = await op.patch(`/notes/${made.body.id}`, { content: "A lost update.", force: true, if_skills_rev: snap.body.rev });
    expect(lost.status).toBe(409);
    expect(lost.body.error_type).toBe("skills_changed");

    for (const [label, tok] of [["none", await pinned("none")], ["stale", atRev]] as const) {
      const api = rest(s.vaultViaHub, tok);
      const replies = [
        await api.get(`/notes/${made.body.id}`),
        await api.get(`/notes?tag=${encodeURIComponent("parachute/skill")}&include_content=true`),
        await api.get(`/notes?search=${encodeURIComponent(R)}`),
        await api.get(`/notes/${made.body.id}/versions`),
        await api.get("/skills"),
      ];
      expect(replies[0]!.status, `${label} by id`).toBe(404);
      for (const r of replies) {
        const text = JSON.stringify(r.body);
        expect(text, `${label}: ${text.slice(0, 200)}`).not.toContain(SECRET);
        expect(text, `${label}: ${text.slice(0, 200)}`).not.toContain(CHANGED);
      }
      // The plain note is still there: only skills are withheld.
      expect((await api.get(`/notes/${plain.body.id}`)).status, `${label} plain note`).toBe(200);

      const c = await mcp(`${s.vaultViaHub}/mcp`, tok);
      try {
        const listed = await c.call("query-records", { type: "parachute/skill" });
        const byId = await c.call("query-records", { id: made.body.id }).catch((e: Error) => e.message);
        for (const out of [listed, byId]) {
          const text = typeof out === "string" ? out : JSON.stringify(out);
          expect(text, `${label} MCP`).not.toContain(SECRET);
          expect(text, `${label} MCP`).not.toContain(CHANGED);
        }
      } finally {
        await c.close();
      }
    }
  });

  test("a malformed skills_pin is refused, never read as unpinned", async () => {
    let refused = "";
    await pinned("ABC").catch((e: Error) => (refused = e.message));
    expect(refused).toContain("skills_pin");
  });
});
