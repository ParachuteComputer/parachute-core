// 0.9's MCP shape (T-318 design §4): eleven tools for an admin, ten for a writer, six for a reader, and add-attachment
// for a writer and an admin since T-476 (a file sent in the call), `docs` at every level (T-476), and `check-applet`
// at every level (T-721: an applet checked as the app runs it). manage-types folds
// the five tag tools, attachment-url the two ticket tools, manage-keys renames manage-token, and query-records
// {path_between} replaces find-path. The record tools (T-407: query-records, create-record, update-record,
// delete-record, list-types) lead. The old names all keep working through 0.9, each with a deprecation line, and the
// nine with a `deprecation` field in their results (the note-named five answer exactly as they did: mcp/records). Since
// T-700 K-8 only the old names Prism's agent allowlists name stay listed (compat/prism); the rest are off tools/list.
import { describe, expect, test } from "bun:test";
import { mcp, pass, runId, safeFetch, services } from "../lib.ts";

const ELEVEN = ["query-records", "create-record", "update-record", "delete-record", "list-types", "check-applet", "vault-info", "docs", "doctor", "read-attachment", "add-attachment", "attachment-url", "manage-types", "update-vault", "manage-keys"];
// A writer sees manage-types (T-476, mcp/write-types): it may make a new type; every other action is admin's.
const WRITER = ["query-records", "create-record", "update-record", "delete-record", "list-types", "check-applet", "vault-info", "docs", "doctor", "read-attachment", "add-attachment", "attachment-url", "manage-types"];
const READER = ["query-records", "list-types", "check-applet", "vault-info", "docs", "doctor", "read-attachment", "attachment-url"];
const ALIASES = ["query-notes", "create-note", "update-note", "delete-note", "list-tags", "find-path", "update-tag", "rename-tag", "merge-tags", "delete-tag", "prune-schema", "request-attachment-upload", "request-attachment-download", "manage-token"];
// The ones Prism's agent allowlists name (compat/prism): still listed.
const PRISM_LISTS = ["query-notes", "create-note", "update-note", "delete-note", "list-tags", "find-path", "request-attachment-download"];

async function session(level: "read" | "write" | "admin") {
  const s = services();
  return mcp(`${s.vaultViaHub}/mcp`, level === "admin" ? s.operatorToken : await pass({ level }));
}

describe("mcp/tools", () => {
  test("each scope sees its new tools first, then the old names marked deprecated", async () => {
    for (const [level, want] of [["admin", ELEVEN], ["write", WRITER], ["read", READER]] as const) {
      const c = await session(level);
      const tools = (await c.client.listTools()).tools;
      const fresh = tools.filter((t) => !t.description?.startsWith("Deprecated"));
      expect(fresh.map((t) => t.name)).toEqual(want);
      const old = tools.filter((t) => t.description?.startsWith("Deprecated"));
      expect(old.every((t) => ALIASES.includes(t.name))).toBe(true);
      if (level === "admin") expect(old.map((t) => t.name).sort()).toEqual([...PRISM_LISTS].sort());
      await c.close();
    }
  });

  test("manage-types updates, renames and deletes a type; the old names still do too, saying what replaced them", async () => {
    const c = await session("admin");
    const a = runId("kind");
    const field = runId("f").replace(/-/g, "_"); // field names are vault-wide: never reuse another suite's
    await c.call("manage-types", { tag: a, fields: { [field]: { type: "string" } } });
    const gone = async (name: string) => (await c.refused("list-tags", { tag: name }))?.error_type === "tag_not_found";
    const renamed = await c.call("manage-types", { action: "rename", old_name: a, new_name: `${a}-x` });
    expect(renamed.deprecation).toBeUndefined();
    expect(await gone(a)).toBe(true);
    const tag = await c.call("list-tags", { tag: `${a}-x` });
    expect(Object.keys(tag.fields ?? {})).toEqual([field]);
    const old = await c.call("rename-tag", { old_name: `${a}-x`, new_name: `${a}-y` });
    expect(old.deprecation).toEqual({ tool: "rename-tag", use: 'manage-types {action: "rename"}', removed_in: "1.0" });
    expect(await gone(`${a}-x`)).toBe(true);
    expect(await gone(`${a}-y`)).toBe(false);
    const del = await c.call("manage-types", { action: "delete", tag: `${a}-y` });
    expect(del.deprecation).toBeUndefined();
    expect(await gone(`${a}-y`)).toBe(true);
    await expect(c.call("manage-types", { action: "explode" })).rejects.toThrow(/needs `action`: update, promote, rename, merge, delete, prune/); // promote: schema 34 (T-643)
    await c.close();
  });

  test("a writer reaches manage-types for lossless schema evolution (T-476/T-581), never for non-empty delete/prune or old names", async () => {
    const c = await session("write");
    const made = runId("w");
    const empty = runId("e");
    await c.call("manage-types", { tag: made, kind: "type" });
    await c.call("manage-types", { tag: empty, kind: "type" });
    await c.call("create-record", { path: runId("r"), types: [made], body: "x" });
    await expect(c.call("manage-types", { action: "delete", tag: made })).rejects.toThrow(/admin/);
    await expect(c.call("manage-types", { action: "prune" })).rejects.toThrow(/admin/);
    expect((await c.call("manage-types", { action: "delete", tag: empty })).deleted).toBe(true);
    await expect(c.call("update-tag", { tag: runId("w") })).rejects.toThrow();
    await c.close();
  });

  test("attachment-url uploads and downloads; a reader may download but not upload", async () => {
    const w = await session("write");
    const path = runId("att");
    await w.call("create-record", { path, body: "x" });
    const bytes = new TextEncoder().encode("made-up attachment bytes");
    const up = await w.call("attachment-url", { action: "upload", record: path, filename: "a.txt", size_bytes: bytes.length });
    expect((await safeFetch(up.url, { method: "PUT", headers: { "content-type": "text/plain" }, body: bytes })).ok).toBe(true);
    const note = await w.call("query-records", { id: path, include_attachments: true });
    const att = (Array.isArray(note) ? note[0] : note).attachments[0];
    // The old parameter name still uploads, through 0.9.
    const old = await w.call("attachment-url", { action: "upload", note: path, filename: "c.txt", size_bytes: 3 });
    expect(typeof old.url).toBe("string");
    await expect(w.call("attachment-url", { action: "upload", record: path, note: path, filename: "d.txt", size_bytes: 3 })).rejects.toThrow(/`record` or `note`, not both/);
    const r = await session("read");
    const down = await r.call("attachment-url", { action: "download", attachment_id: att.id });
    expect(await (await safeFetch(down.url)).text()).toBe("made-up attachment bytes");
    await expect(r.call("attachment-url", { action: "upload", note: path, filename: "b.txt", size_bytes: 3 })).rejects.toThrow(/vault:.*:write/);
    await w.close();
    await r.close();
  });

  test("query-records {path_between} finds the link path find-path found", async () => {
    const c = await session("write");
    const a = runId("pa");
    const b = runId("pb");
    await c.call("create-record", { records: [{ path: b, body: "end" }, { path: a, body: `to [[${b}]]` }] });
    const fresh = await c.call("query-records", { path_between: { source: a, target: b } });
    expect((await c.call("query-notes", { path_between: { source: a, target: b } })).path).toEqual(fresh.path);
    const old = await c.call("find-path", { source: a, target: b });
    expect(fresh.path).toHaveLength(2);
    expect(old.path).toEqual(fresh.path);
    expect(old.deprecation.use).toContain("path_between");
    await c.close();
  });

  test("manage-keys mints and revokes, as manage-token did", async () => {
    const s = services();
    const c = await session("admin");
    const m = await c.call("manage-keys", { action: "mint", scope: `vault:${s.vaultName}:read`, ttl_seconds: 600, description: runId("key") });
    expect(m.token.split(".")).toHaveLength(3);
    const r = await c.call("manage-keys", { action: "revoke", jti: m.jti });
    expect(r.ok).toBe(true);
    const list = await c.call("manage-token", { action: "list" });
    expect(list.tokens.find((t: any) => t.jti === m.jti)?.revoked_at).toBeTruthy();
    await c.close();
  });
});
