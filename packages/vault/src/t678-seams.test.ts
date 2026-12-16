/**
 * T-678: the seams 48 cold-agent runs tripped on, through the server's MCP tools (`generateScopedMcpTools`) as a
 * connection with a write key or an admin key calls them. Each test failed before its fix.
 */
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdirSync, rmSync, existsSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { writeVaultConfig } from "./config.ts";
import { getVaultStore, clearVaultStoreCache } from "./vault-store.ts";
import { generateScopedMcpTools } from "./mcp-tools.ts";
import type { AuthResult } from "./auth.ts";

let tmpHome: string;
let prevHome: string | undefined;

beforeEach(() => {
  tmpHome = join(tmpdir(), `vault-t678-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(join(tmpHome, "vault", "data"), { recursive: true });
  prevHome = process.env.PARACHUTE_HOME;
  process.env.PARACHUTE_HOME = tmpHome;
  clearVaultStoreCache();
});

afterEach(() => {
  clearVaultStoreCache();
  if (prevHome === undefined) delete process.env.PARACHUTE_HOME;
  else process.env.PARACHUTE_HOME = prevHome;
  if (existsSync(tmpHome)) rmSync(tmpHome, { recursive: true, force: true });
});

function seedVault(name: string) {
  writeVaultConfig({ name, api_keys: [], created_at: new Date().toISOString() } as any);
  return getVaultStore(name);
}

function authFor(vaultName: string, verb: "write" | "admin"): AuthResult {
  const verbs = verb === "admin" ? ["read", "write", "admin"] : ["read", "write"];
  return {
    permission: "full",
    scopes: verbs.map((v) => `vault:${vaultName}:${v}`),
    legacyDerived: false,
    scoped_tags: null,
    vault_name: null,
    caller_jti: null,
    actor: "owner-1",
    via: "mcp",
  };
}

async function tools(vault: string, verb: "write" | "admin") {
  const list = await generateScopedMcpTools(vault, authFor(vault, verb));
  const call = (name: string, args: Record<string, unknown>): Promise<any> => {
    const t = list.find((x) => x.name === name);
    if (!t) throw new Error(`not listed: ${name}`);
    return Promise.resolve(t.execute(args));
  };
  return { list, call };
}

async function refusal(p: Promise<unknown>): Promise<{ message: string; error_type?: string }> {
  try {
    await p;
  } catch (e) {
    return e as { message: string; error_type?: string };
  }
  throw new Error("expected a refusal");
}

describe("T-678: doctor's remedies say when they need an admin key, and are true for a write key", () => {
  test("a reference gap some values of which name no record: the remedy says admin, and the write key is refused in those words", async () => {
    const store = seedVault("gap");
    await store.upsertTagRecord("client", { kind: "type", fields: {} });
    await store.upsertTagRecord("invoice", { kind: "type", fields: { client: { type: "string" } } });
    await store.createNote("Elena", { path: "Clients/Elena Ruiz", tags: ["client"] });
    await store.createNote("Marco", { path: "Clients/Marco Silva", tags: ["client"] });
    await store.createNote("", { path: "Invoices/1", tags: ["invoice"], metadata: { client: "Elena Ruiz" } });
    await store.createNote("", { path: "Invoices/2", tags: ["invoice"], metadata: { client: "Marco Silva" } });
    const stray = await store.createNote("", { path: "Invoices/3", tags: ["invoice"], metadata: { client: "Someone Else" } });

    const w = await tools("gap", "write");
    const gap = (await w.call("doctor", {})).findings.find((f: any) => f.type === "declared_reference_gap" && f.subject === "client");
    expect(gap.remedy).toContain('manage-types {name: "invoice", fields: {"client": {type: "reference", target_types: ["client"]}}}');
    expect(gap.remedy).toContain("needs an admin key");

    const call = { name: "invoice", fields: { client: { type: "reference", target_types: ["client"] } } };
    const refused = await refusal(w.call("manage-types", call));
    expect(refused.error_type).toBe("insufficient_scope");
    expect(refused.message).toContain("needs an admin key");

    // Fix the stray value, as the remedy says: now the remedy asks for no admin key, and the write key's call lands.
    await store.updateNote(stray.id, { metadata: { client: "Marco Silva" }, skipUpdatedAt: true } as any);
    const fixed = (await w.call("doctor", {})).findings.find((f: any) => f.type === "declared_reference_gap" && f.subject === "client");
    expect(fixed.remedy).not.toContain("admin");
    await w.call("manage-types", call);
    expect((await store.getTagRecord("invoice"))?.fields?.client?.type).toBe("reference");
  });

  test("history_storage says it is the operator's, not something for the AI or the person to do", async () => {
    const store = seedVault("hist");
    const n = await store.createNote("one", { path: "Notes/A" });
    await store.updateNote(n.id, { content: "two", skipUpdatedAt: true } as any);
    await store.updateNote(n.id, { content: "three", skipUpdatedAt: true } as any);
    const a = await tools("hist", "admin");
    const f = (await a.call("doctor", {})).findings.find((x: any) => x.type === "history_storage");
    expect(f).toBeDefined();
    expect(f.remedy).toMatch(/^Operator only: nothing for an AI or a user to do\./);
  });
});

describe("T-678: manage-types", () => {
  test("merge takes `kind` and ignores it: merge works on types and tags alike", async () => {
    const store = seedVault("merge");
    const a = await store.createNote("a", { path: "A", tags: ["movie"] });
    await store.createNote("b", { path: "B", tags: ["film"] });
    const w = await tools("merge", "write");
    await w.call("manage-types", { action: "merge", sources: ["movie"], target: "film", kind: "tag" });
    expect((await store.getNote(a.id))?.tags).toContain("film");
    // A kind that isn't one is still refused, with what merge takes.
    const odd = await refusal(w.call("manage-types", { action: "merge", sources: ["film"], target: "x", kind: "label" }));
    expect(odd.message).toContain('Accepted parameters for action "merge"');
  });

  test("a field another type declares differently: the refusal names that type, the vault-wide rule and the call", async () => {
    seedVault("conflict");
    const a = await tools("conflict", "admin");
    await a.call("manage-types", { name: "book", fields: { rating: { type: "integer" } } });
    const r = await refusal(a.call("manage-types", { name: "film", fields: { rating: { type: "string" } } }));
    expect(r.error_type).toBe("tag_field_conflict");
    expect(r.message).toContain('type "book" declares it "integer"');
    expect(r.message).toContain("A field name means the same in every type that declares it");
    expect(r.message).toContain('declare it here as {type: "integer"}');
  });

  test("a write key's retype checks `target_types` (the documented name), not only the old `target_tags`", async () => {
    const store = seedVault("targets");
    await store.upsertTagRecord("client", { kind: "type", fields: {} });
    await store.upsertTagRecord("person", { kind: "type", fields: {} });
    await store.upsertTagRecord("invoice", { kind: "type", fields: { client: { type: "string" } } });
    await store.createNote("Ada", { path: "People/Ada", tags: ["person"] });
    await store.createNote("", { path: "Invoices/1", tags: ["invoice"], metadata: { client: "People/Ada" } });
    const w = await tools("targets", "write");
    // Ada is a person, not a client: binding the field to clients would leave this value failing, so it is admin's call.
    const r = await refusal(w.call("manage-types", { name: "invoice", fields: { client: { type: "reference", target_types: ["client"] } } }));
    expect(r.error_type).toBe("insufficient_scope");
    expect((await store.getTagRecord("invoice"))?.fields?.client?.type).toBe("string");
  });

  test("a write key refused for admin work hears the key level in plain words", async () => {
    seedVault("prune");
    const w = await tools("prune", "write");
    const r = await refusal(w.call("manage-types", { action: "prune", apply: true }));
    expect(r.error_type).toBe("insufficient_scope");
    expect(r.message).toContain("needs an admin key (scope 'vault:prune:admin')");
  });
});

describe("T-678: links on the record tools", () => {
  test("tools/list shows a link's own facts (`fields`) and how to name its relationship", async () => {
    seedVault("schema");
    const w = await tools("schema", "write");
    const create = w.list.find((t) => t.name === "create-record")!;
    const item = (create.inputSchema.properties as any).links.items;
    expect(item.properties.fields).toMatchObject({ type: "object" });
    expect(item.properties.metadata).toBeUndefined();
    expect(item.properties.relationship.description).toContain("Kebab-case verb");
    const update = w.list.find((t) => t.name === "update-record")!;
    expect((update.inputSchema.properties as any).links.description).toContain("fields?");
    // The note door keeps its own word.
    const ref = await w.call("vault-info", { help: "create-note" });
    expect(ref.parameters.properties.links.items.properties.metadata).toBeDefined();
  });

  test("a link's facts go in as `fields` (or `metadata`) and come back as `fields`", async () => {
    seedVault("facts");
    const w = await tools("facts", "write");
    await w.call("create-record", { path: "People/Jonas", body: "J" });
    await w.call("create-record", { path: "People/Maya", body: "M", links: [{ target: "People/Jonas", relationship: "mentors", fields: { since: "2024" } }] });
    await w.call("update-record", { id: "People/Maya", force: true, links: { add: [{ target: "People/Jonas", relationship: "knows", metadata: { where: "school" } }] } });
    const read = await w.call("query-records", { id: "People/Maya", include_links: true });
    // T-655 D11: grouped by relationship; a link's facts ride its item.
    const facts = Object.fromEntries(read.links.out.filter((g: any) => g.relationship !== "wikilink").map((g: any) => [g.relationship, g.items[0].fields]));
    expect(facts).toEqual({ mentors: { since: "2024" }, knows: { where: "school" } });
    const both = await refusal(w.call("create-record", { path: "X", links: [{ target: "People/Jonas", relationship: "r", fields: {}, metadata: {} }] }));
    expect(both.message).toContain("not both");
  });
});

describe("T-678: update-record's precondition says what its description says", () => {
  test("append alone needs no if_updated_at; append with links does, and the refusal says why", async () => {
    seedVault("pre");
    const w = await tools("pre", "write");
    const desc = w.list.find((t) => t.name === "update-record")!.description;
    expect(desc).toContain("Except a lone append/prepend, pass `if_updated_at`");
    await w.call("create-record", { path: "Notes/Log", body: "one" });
    await w.call("create-record", { path: "Notes/Other", body: "x" });
    await w.call("update-record", { id: "Notes/Log", append: "\ntwo" });
    const r = await refusal(w.call("update-record", { id: "Notes/Log", append: "\nthree", links: { add: [{ target: "Notes/Other", relationship: "follows" }] } }));
    expect((r as { code?: string }).code).toBe("PRECONDITION_REQUIRED");
    expect(r.message).toContain("Only a lone append/prepend goes without; with links, fields, tags, types or a path beside it");
  });
});
