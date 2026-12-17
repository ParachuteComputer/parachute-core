// T-685 (round 5b, P0): a tag-scoped pass reads and restores no history.
//
// Versions don't record the tags a record had when they were saved. So a record written under a tag the pass can't
// see (or with no tag), redacted, then retagged into the pass's scope, kept its secret in version 0, and a pass
// scoped to the new tag could list that version, read it, and restore it into the live record. Until versions carry
// their tags, a tag-scoped pass gets 403 `tag_scope_violation` on every history read and on restore (REST), and the
// same refusal from MCP `query-notes {versions}`. A note it can't see still answers 404, as before.
//
// Proved red by reverting the guard in packages/vault core/src/rest/notes.ts (REST) and core/src/mcp-scope.ts (MCP)
// and rebuilding the candidate; the mutants `history-scope-rest-gone` and `history-scope-mcp-gone` do the same.
import { beforeAll, describe, expect, test } from "bun:test";
import { mcp, operator, rest, runId, services } from "../lib.ts";
import { pass } from "./_lib.ts";

const R = runId("hist").replace(/-/g, "");
const s = services();
const op = operator();
const PUBLIC = `${R}public`;
const PRIVATE = `${R}private`;

interface Case {
  what: string;
  id: string;
  canary: string;
}
const cases: Case[] = [];

/** A record saved with a secret under `tags`, then redacted and retagged into PUBLIC by the owner. */
async function redacted(what: string, tags: string[]): Promise<Case> {
  const canary = `zq${R}${what}canary`;
  const made = await op.post("/notes", { content: `secret ${canary}`, path: `${R}/${what}`, tags });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  const fixed = await op.patch(`/notes/${made.body.id}`, {
    content: "redacted summary",
    tags: { add: [PUBLIC], remove: tags },
    if_updated_at: made.body.updatedAt,
  });
  expect(fixed.status, JSON.stringify(fixed.body)).toBe(200);
  return { what, id: made.body.id, canary };
}

let reader = "";
let writer = "";
beforeAll(async () => {
  cases.push(await redacted("private", [PRIVATE]), await redacted("untagged", []));
  reader = await pass({ level: "read", tags: [PUBLIC] });
  writer = await pass({ level: "write", tags: [PUBLIC] });
});

describe("a tag-scoped pass reads and restores no history (T-685 P0)", () => {
  test("positive control: the pass reads the redacted record, and the owner still reads version 0", async () => {
    for (const c of cases) {
      const live = await rest(s.vaultViaHub, reader).get(`/notes/${c.id}`);
      expect(live.status).toBe(200);
      expect(JSON.stringify(live.body)).not.toContain(c.canary);
      const v0 = await op.get(`/notes/${c.id}/versions/0`);
      expect(v0.status).toBe(200);
      expect(JSON.stringify(v0.body)).toContain(c.canary);
    }
  });

  test("REST: listing, reading a version and restoring are refused 403 tag_scope_violation, and nothing comes back", async () => {
    for (const c of cases) {
      for (const path of [`/notes/${c.id}/versions`, `/notes/${c.id}/versions/0`, `/records/${c.id}/versions`, `/records/${c.id}/versions/0`]) {
        const r = await rest(s.vaultViaHub, reader).get(path);
        expect({ what: c.what, path, status: r.status, type: r.body?.error_type }).toEqual({ what: c.what, path, status: 403, type: "tag_scope_violation" });
        expect(JSON.stringify(r.body)).not.toContain(c.canary);
      }
      const live = await rest(s.vaultViaHub, writer).get(`/notes/${c.id}`);
      for (const path of [`/notes/${c.id}/restore`, `/records/${c.id}/restore`]) {
        const r = await rest(s.vaultViaHub, writer).post(path, { version_ix: 0, if_updated_at: live.body.updatedAt });
        expect({ what: c.what, path, status: r.status, type: r.body?.error_type }).toEqual({ what: c.what, path, status: 403, type: "tag_scope_violation" });
        expect(JSON.stringify(r.body)).not.toContain(c.canary);
      }
      const after = await op.get(`/notes/${c.id}`);
      expect(after.body.content).toBe("redacted summary");
    }
  });

  test("MCP: query-notes {versions} is refused tag_scope_violation, and nothing comes back", async () => {
    const client = await mcp(`${s.vaultViaHub}/mcp`, reader);
    try {
      for (const c of cases) {
        for (const versions of [{ note_id: c.id }, { note_id: c.id, version_ix: 0 }]) {
          const r = await client.call("query-notes", { versions }).then((x) => x, (e) => (e as { refusal?: unknown }).refusal ?? { thrown: (e as Error).message }) as any;
          expect({ what: c.what, versions, type: r?.error_type }).toEqual({ what: c.what, versions, type: "tag_scope_violation" });
          expect(JSON.stringify(r)).not.toContain(c.canary);
        }
      }
    } finally {
      await client.close();
    }
  });

  test("a record the pass can't see still answers 404, not 403", async () => {
    const hidden = await op.post("/notes", { content: `hidden zq${R}hidden`, path: `${R}/hidden`, tags: [PRIVATE] });
    expect(hidden.status).toBe(201);
    const r = await rest(s.vaultViaHub, reader).get(`/notes/${hidden.body.id}/versions`);
    expect(r.status).toBe(404);
    expect(JSON.stringify(r.body)).not.toContain(`zq${R}hidden`);
  });
});
