// The one tag-change guard's policy (T-576): who may pass a fence with force, and what each caller hears. The box's
// REST and MCP and Parachute Cloud all call it; the contracts (safety/scope-gaps, gap 6) pin it end to end on the box.
import { beforeEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { SqliteStore } from "./store.js";
import { tagChangeGuard, type TagHolders } from "./tag-change-guard.js";

let store: SqliteStore;

beforeEach(async () => {
  store = new SqliteStore(new Database(":memory:"));
  await store.upsertTagRecord("kid", { parent_names: ["kept"] });
});

const holders: TagHolders = { keys: [{ name: "family-ipad", tags: ["kept"] }], privateTags: ["secret"], publishedTag: "publish" };
const admin = { admin: true, scoped: false, vaultName: "v" };
const write = { admin: false, scoped: false, vaultName: "v" };

describe("tagChangeGuard", () => {
  it("admin without force: 409 tag_in_use naming the key, the private tag and the published tag", () => {
    const r = tagChangeGuard(store, { kind: "rename", from: "kept", to: "kept2" }, holders, admin);
    expect(r?.status).toBe(409);
    expect(r?.body).toMatchObject({ error_type: "tag_in_use", keys: ["family-ipad"] });
    expect(tagChangeGuard(store, { kind: "delete", tag: "secret/diary" }, holders, admin)?.body).toMatchObject({ private_tags: ["secret"] });
    expect(tagChangeGuard(store, { kind: "rename", from: "publish", to: "pub" }, holders, admin)?.body).toMatchObject({ published_tag: "publish" });
    // through a declared parent: `kid` is under `kept`
    expect(tagChangeGuard(store, { kind: "merge", sources: ["kid"], target: "other" }, holders, admin)?.status).toBe(409);
  });

  it("admin with force goes ahead, without reading the holders", () => {
    let read = 0;
    const source = () => (read++, holders);
    expect(tagChangeGuard(store, { kind: "delete", tag: "kept" }, source, { ...admin, force: true })).toBeNull();
    expect(read).toBe(0);
  });

  it("a caller without admin is refused 403 insufficient_scope, with force or without, naming the admin scope", () => {
    for (const force of [false, true]) {
      const r = tagChangeGuard(store, { kind: "rename", from: "kept", to: "kept2" }, holders, { ...write, force });
      expect(r?.status).toBe(403);
      expect(r?.body).toMatchObject({ error: "Forbidden", error_type: "insufficient_scope", required_scope: "vault:v:admin", keys: ["family-ipad"] });
      expect(String(r?.body.message)).not.toMatch(/repeat with force/i);
    }
    expect(tagChangeGuard(store, { kind: "reparent", tag: "free", parents: ["secret"] }, holders, { ...write, force: true })?.status).toBe(403);
  });

  it("a change no holder names goes ahead for anyone", () => {
    expect(tagChangeGuard(store, { kind: "rename", from: "free", to: "free2" }, holders, write)).toBeNull();
    expect(tagChangeGuard(store, { kind: "rename", from: "free", to: "free2" }, holders, admin)).toBeNull();
  });

  it("a tag-scoped admin's refusal names nothing, and every change needs force", () => {
    const r = tagChangeGuard(store, { kind: "rename", from: "free", to: "free2" }, holders, { ...admin, scoped: true });
    expect(r?.status).toBe(409);
    expect(JSON.stringify(r?.body)).not.toMatch(/family-ipad|secret|kept/);
    expect(tagChangeGuard(store, { kind: "rename", from: "free", to: "free2" }, holders, { ...admin, scoped: true, force: true })).toBeNull();
    // a tag-scoped write pass: refused 403, and not told to repeat with force, which can't pass for it
    const w = tagChangeGuard(store, { kind: "rename", from: "free", to: "free2" }, holders, { ...write, scoped: true, force: true });
    expect(w?.status).toBe(403);
    expect(String(w?.body.message)).not.toMatch(/repeat with force/i);
  });

  it("holders that can't be read refuse (fail closed)", () => {
    const keysGone: TagHolders = { keys: { unreadable: "hub.db locked" }, privateTags: [] };
    expect(tagChangeGuard(store, { kind: "rename", from: "free", to: "free2" }, keysGone, admin)?.status).toBe(409);
    const privGone: TagHolders = { keys: [], privateTags: { unreadable: "bad yaml" } };
    expect(tagChangeGuard(store, { kind: "delete", tag: "free" }, privGone, write)?.status).toBe(403);
  });

  it("a `#` or a space on the name a change writes is read as the store writes it", () => {
    expect(tagChangeGuard(store, { kind: "merge", sources: ["free"], target: "#kept" }, holders, admin)?.status).toBe(409);
    expect(tagChangeGuard(store, { kind: "rename", from: "free", to: " kept/x" }, holders, admin)?.status).toBe(409);
  });
});
