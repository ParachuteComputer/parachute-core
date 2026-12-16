// Surface D, T-456: every tool says what it does to the vault (MCP tool annotations), at every door.
//
// Why: with no annotations a client must assume every tool changes things. ChatGPT does: its "Allow read-only tools"
// setting still asked before every read (2026-11-12 session, evidence in the p09-lock repo). So each listed tool
// carries all four hints (readOnlyHint, destructiveHint, idempotentHint, openWorldHint), and they are honest: a client
// may skip asking for a read-only tool, so a tool is read-only only if nothing this connection may call on it changes
// the vault. A tool that needs more than read to see is never read-only. `vault-info` is strictly read-only at every
// level (T-573); `update-vault` is the admin-only tool for changing the vault description; `attachment-url` uploads
// for a writer and only downloads for a reader. The checks lean on what the door shows and does
// (which tools each level sees, which calls it refuses), not on a copy of the table.
// Red before T-456: no tool carried annotations (`tools/list` had none).
import { describe, expect, test } from "bun:test";
import { accountSession, door, fp, lacks, mcp, rest } from "./_door.ts";

const is091 = door().release === "0.9.1";
const HINTS = ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"] as const;
const MCP_DOCS_URL = "https://parachute.computer/docs/build/reference/mcp/";
const DOCS_URL_TOOLS = ["query-records", "create-record", "update-record", "query-notes", "create-note", "update-note"] as const;
type Tool = { name: string; title?: unknown; description?: string; annotations?: Record<string, unknown> };

async function listed(level: "read" | "write" | "admin", opts: { url?: string; bearer?: string } = {}): Promise<Tool[]> {
  const c = await mcp(level, opts);
  try {
    return (await c.tools()) as Tool[];
  } finally {
    await c.close();
  }
}

/** Every tool carries the four hints as booleans, a human-readable `annotations.title` mirrored at top-level `title`
 *  (T-573), and none reaches past this door but `docs`, which reads the docs site (T-476) and says so. */
function expectHints(where: string, tools: Tool[]) {
  for (const t of tools) {
    const a = t.annotations ?? {};
    expect({ where, tool: t.name, hints: HINTS.map((h) => typeof a[h]) }).toEqual({ where, tool: t.name, hints: HINTS.map(() => "boolean") });
    expect({
      where,
      tool: t.name,
      hasTitle: typeof a.title === "string" && a.title.trim().length > 0 && a.title !== t.name,
      topLevelMatches: t.title === a.title,
    }).toEqual({ where, tool: t.name, hasTitle: true, topLevelMatches: true });
    expect({ where, tool: t.name, openWorld: a.openWorldHint }).toEqual({ where, tool: t.name, openWorld: t.name === "docs" });
    // A read-only tool destroys nothing; a removal is destructive.
    if (a.readOnlyHint) expect({ tool: t.name, destructive: a.destructiveHint }).toEqual({ tool: t.name, destructive: false });
    if (/^delete-|^revoke-/.test(t.name)) expect({ tool: t.name, destructive: a.destructiveHint, readOnly: a.readOnlyHint }).toEqual({ tool: t.name, destructive: true, readOnly: false });
  }
}

describe.skipIf(!is091)("tools say what they do", () => {
  test("each level's tools carry the four hints; a tool a reader can't see is never read-only", async () => {
    const read = await listed("read");
    const write = await listed("write");
    const admin = await listed("admin");
    for (const [level, tools] of [["read", read], ["write", write], ["admin", admin]] as const) expectHints(level, tools);

    const readNames = new Set(read.map((t) => t.name));
    const writeNames = new Set(write.map((t) => t.name));
    // Needs write or admin to see: it changes the vault.
    for (const t of [...write.filter((t) => !readNames.has(t.name)), ...admin.filter((t) => !writeNames.has(t.name))]) {
      expect({ tool: t.name, readOnly: t.annotations?.readOnlyHint }).toEqual({ tool: t.name, readOnly: false });
    }
    // A reader can change nothing, so every tool it sees is read-only for it.
    for (const t of read) expect({ tool: t.name, readOnly: t.annotations?.readOnlyHint }).toEqual({ tool: t.name, readOnly: true });
    fp("annotations/read-only.tools", read.filter((t) => t.annotations?.readOnlyHint).map((t) => t.name).sort());
    fp("annotations/destructive.tools", admin.filter((t) => t.annotations?.destructiveHint).map((t) => t.name).sort());
  });

  test("vault-info is strictly read-only at every level; update-vault is admin-only; attachment-url follows write access", async () => {
    const hint = (tools: Tool[], name: string) => tools.find((t) => t.name === name)?.annotations?.readOnlyHint;
    const [read, write, admin] = [await listed("read"), await listed("write"), await listed("admin")];
    const before = (await rest("read").get("/vault")).body.description;

    // T-573: vault-info is strictly read-only at read, write, AND admin.
    for (const [level, tools] of [["read", read], ["write", write], ["admin", admin]] as const) {
      const vi = tools.find((t) => t.name === "vault-info");
      expect(vi?.annotations, `vault-info@${level}`).toEqual({
        title: "Vault info",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      });
    }

    // T-573: update-vault is listed ONLY for admin, marked destructive + idempotent.
    expect(read.find((t) => t.name === "update-vault")).toBeUndefined();
    expect(write.find((t) => t.name === "update-vault")).toBeUndefined();
    expect(admin.find((t) => t.name === "update-vault")?.annotations).toEqual({
      title: "Update vault",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    });

    // An admin changes the description via update-vault, and vault-info refuses description even for admin.
    const a = await mcp("admin");
    try {
      const viRefused = await a.call("vault-info", { description: "should not work" }).then(() => null, (e: Error) => e.message);
      expect(viRefused).toMatch(/update-vault/i);
      expect((await rest("read").get("/vault")).body.description).toBe(before);

      await a.call("update-vault", { description: "set by an admin" });
      expect((await rest("read").get("/vault")).body.description).toBe("set by an admin");

      // A writer can call neither vault-info {description} nor update-vault.
      const w = await mcp("write");
      try {
        const refusedInfo = await w.call("vault-info", { description: "set by a writer" }).then(() => null, (e: Error) => e.message);
        expect(refusedInfo).toMatch(/update-vault/i);
        const refusedUpdate = await w.call("update-vault", { description: "set by a writer" }).then(() => null, (e: Error) => e.message);
        expect(refusedUpdate).toMatch(/Unknown tool|admin/i);
      } finally {
        await w.close();
      }
      expect((await rest("read").get("/vault")).body.description).toBe("set by an admin");
    } finally {
      await a.call("update-vault", { description: before ?? null }).catch(() => {}); // later files read the door's description
      await a.close();
    }
    expect((await rest("read").get("/vault")).body.description).toBe(before);

    // A reader is refused an upload ticket, so attachment-url only downloads for it; a writer's adds a file.
    const r = await mcp("read");
    try {
      const upload = await r.call("attachment-url", { action: "upload", record: "nowhere", filename: "a.txt", size_bytes: 3 }).then(() => null, (e: Error) => e.message);
      expect(upload).toMatch(/write|Forbidden/i);
    } finally {
      await r.close();
    }
    expect({ read: hint(read, "attachment-url"), write: hint(write, "attachment-url") }).toEqual({ read: true, write: false });
  });

  // The account door through a session every door accepts (accountSession).
  test.skipIf(lacks("account-door-key") && lacks("oauth-approval"))("the account door's tools carry them too, and a vault tool keeps the vault's own", async () => {
    const d = door();
    const s = await accountSession({ levels: { [d.vault]: "write" } });
    try {
      const tools = (await s.tools()) as Tool[];
      expect(tools.length).toBeGreaterThan(0);
      expectHints("account", tools);
      const byName = new Map(tools.map((t) => [t.name, t]));
      expect({ tool: "list-vaults", listed: byName.has("list-vaults") }).toEqual({ tool: "list-vaults", listed: true });
      expect({ tool: "list-vaults", readOnly: byName.get("list-vaults")!.annotations?.readOnlyHint }).toEqual({ tool: "list-vaults", readOnly: true });
      const vault = new Map((await listed("write")).map((t) => [t.name, t]));
      for (const t of tools) {
        const own = vault.get(t.name);
        if (own) {
          expect({ tool: t.name, hints: t.annotations }).toEqual({ tool: t.name, hints: own.annotations });
          expect({ tool: t.name, title: t.title }).toEqual({ tool: t.name, title: own.title });
        }
      }
      fp("annotations/account.read-only.tools", tools.filter((t) => t.annotations?.readOnlyHint).map((t) => t.name).sort());
    } finally {
      await s.close();
    }

    // An admin session on the account door: a box's owner holds one; a cloud-style door gives no app the whole account
    // (deliberate.json `account-door-admin`).
    if (!lacks("account-door-admin")) {
      const admin = await accountSession({ levels: { [d.vault]: "admin" } });
      try {
        const tools = (await admin.tools()) as Tool[];
        expectHints("account-admin", tools);
        const byName = new Map(tools.map((t) => [t.name, t]));
        expect({ tool: "list-vaults", readOnly: byName.get("list-vaults")?.annotations?.readOnlyHint }).toEqual({ tool: "list-vaults", readOnly: true });
        expect({ tool: "create-vault", readOnly: byName.get("create-vault")?.annotations?.readOnlyHint }).toEqual({ tool: "create-vault", readOnly: false });
        if (!lacks("share-a-vault")) {
          for (const n of ["list-access", "grant-access", "revoke-access"]) expect({ tool: n, listed: byName.has(n) }).toEqual({ tool: n, listed: true });
          expect({ tool: "list-access", readOnly: byName.get("list-access")!.annotations?.readOnlyHint }).toEqual({ tool: "list-access", readOnly: true });
          for (const n of ["grant-access", "revoke-access"]) expect({ tool: n, readOnly: byName.get(n)!.annotations?.readOnlyHint }).toEqual({ tool: n, readOnly: false });
        }
        const vault = new Map((await listed("admin")).map((t) => [t.name, t]));
        for (const t of tools) {
          const own = vault.get(t.name);
          if (own) {
            expect({ tool: t.name, hints: t.annotations }).toEqual({ tool: t.name, hints: own.annotations });
            expect({ tool: t.name, title: t.title }).toEqual({ tool: t.name, title: own.title });
          }
        }
      } finally {
        await admin.close();
      }
    }
  });

  test("record and note read/write tools reference the MCP API docs URL (T-573)", async () => {
    const write = await listed("write");
    const byName = new Map(write.map((t) => [t.name, t]));
    for (const name of DOCS_URL_TOOLS) {
      const tool = byName.get(name);
      expect(tool, `${name} listed for write`).toBeDefined();
      expect(tool!.description ?? "", name).toContain(MCP_DOCS_URL);
    }
  });
});
