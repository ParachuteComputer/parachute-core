/**
 * Unit tests for the K-1a portable REST primitives (`scope.ts` host callback,
 * `json.ts` Web-standard body parsing, and `store.ts` async `releaseAttachmentFile`
 * + `afterResponse` seam).
 */

import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { SqliteStore } from "../store.js";
import {
  MAX_JSON_BODY_BYTES,
  expandTokenTagScope,
  expandTokenTagScopeNow,
  jsonWithWarnings,
  noteWithinTagScope,
  parseJsonBody,
  resolvePrivateTags,
  scopeDeniesAll,
  type PrivateTagsHost,
} from "./index.js";

const OWNER = { skillAuthority: "caller-may" as const };

describe("core/src/rest/scope.ts host callback", () => {
  test("state: none allows scoped tags with no private exclusions", async () => {
    const store = new SqliteStore(new Database(":memory:"));
    const host: PrivateTagsHost = {
      vaultName: "demo",
      privateTags: () => ({ state: "none" }),
    };

    expect(resolvePrivateTags(host)).toEqual({ ok: true, tags: [] });
    const allowed = await expandTokenTagScope(store, ["project"], host);
    expect(allowed).not.toBeNull();
    expect(scopeDeniesAll(allowed)).toBe(false);
    expect(noteWithinTagScope({ id: "1", content: "", createdAt: "", tags: ["project", "capture"] }, allowed, ["project"])).toBe(true);
  });

  test("state: ok enforces private_tags deny-wins for both async and sync expansion", async () => {
    const store = new SqliteStore(new Database(":memory:"));
    const host: PrivateTagsHost = {
      vaultName: "demo",
      privateTags: () => ({ state: "ok", tags: ["capture"] }),
    };

    for (const allowed of [
      await expandTokenTagScope(store, ["project"], host),
      expandTokenTagScopeNow(store, ["project"], host),
    ]) {
      expect(allowed).not.toBeNull();
      expect(scopeDeniesAll(allowed)).toBe(false);
      expect(noteWithinTagScope({ id: "1", content: "", createdAt: "", tags: ["project"] }, allowed, ["project"])).toBe(true);
      expect(noteWithinTagScope({ id: "2", content: "", createdAt: "", tags: ["project", "capture"] }, allowed, ["project"])).toBe(false);
    }
  });

  test("state: invalid fails closed for both async and sync expansion", async () => {
    const store = new SqliteStore(new Database(":memory:"));
    const host: PrivateTagsHost = {
      vaultName: "broken",
      privateTags: () => ({ state: "invalid" }),
    };

    expect(resolvePrivateTags(host).ok).toBe(false);
    for (const allowed of [
      await expandTokenTagScope(store, ["project"], host),
      expandTokenTagScopeNow(store, ["project"], host),
    ]) {
      expect(scopeDeniesAll(allowed)).toBe(true);
      expect(noteWithinTagScope({ id: "1", content: "", createdAt: "", tags: ["project"] }, allowed, ["project"])).toBe(false);
    }
  });
});

describe("core/src/rest/json.ts Web-standard helpers", () => {
  test("parseJsonBody validates valid object, malformed JSON, wrong shape, and Content-Length cap", async () => {
    const ok = await parseJsonBody(new Request("http://localhost/test", { method: "POST", body: JSON.stringify({ a: 1 }) }));
    expect(ok).toEqual({ ok: true, body: { a: 1 } });

    const bad = await parseJsonBody(new Request("http://localhost/test", { method: "POST", body: "{not json" }));
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.response.status).toBe(400);

    const arr = await parseJsonBody(new Request("http://localhost/test", { method: "POST", body: "[1,2]" }));
    expect(arr.ok).toBe(false);
    if (!arr.ok) expect(arr.response.status).toBe(400);

    const arrAllowed = await parseJsonBody(
      new Request("http://localhost/test", { method: "POST", body: "[1,2]" }),
      { requireObject: false },
    );
    expect(arrAllowed).toEqual({ ok: true, body: [1, 2] });

    const bigHeader = await parseJsonBody(
      new Request("http://localhost/test", {
        method: "POST",
        headers: { "content-length": String(MAX_JSON_BODY_BYTES + 1) },
        body: "{}",
      }),
    );
    expect(bigHeader.ok).toBe(false);
    if (!bigHeader.ok) expect(bigHeader.response.status).toBe(413);
  });

  test("jsonWithWarnings percent-encodes non-ASCII warning messages", () => {
    const res = jsonWithWarnings({ ok: true }, [{ code: "removed_param", message: "use bracket filters — not flat ones" }]);
    const raw = res.headers.get("X-Parachute-Warnings");
    expect(raw).toBeTruthy();
    expect(JSON.parse(decodeURIComponent(raw!))).toEqual([
      { code: "removed_param", message: "use bracket filters — not flat ones" },
    ]);
  });
});

describe("store.ts async releaseAttachmentFile + afterResponse", () => {
  test("hands async release promises to afterResponse and logs rejections without undoing delete", async () => {
    const tracked: Promise<unknown>[] = [];
    const released: string[] = [];

    const store = new SqliteStore(new Database(":memory:"), {
      releaseAttachmentFile: async (path) => {
        await Promise.resolve();
        if (path.endsWith("fail.png")) throw new Error("simulated R2 error");
        released.push(path);
      },
      afterResponse: (p) => {
        tracked.push(p);
      },
    });

    const n = await store.createNote("body", { path: "async/release" });
    await store.addAttachment(n.id, "2026-12-11/ok.png", "image/png", undefined, OWNER);
    await store.addAttachment(n.id, "2026-12-11/fail.png", "image/png", undefined, OWNER);

    await store.deleteNote(n.id, OWNER);
    expect(await store.getNote(n.id)).toBeNull();
    expect(tracked.length).toBe(2);

    // Every tracked promise must settle without rejecting (rejection was caught and logged).
    await Promise.all(tracked);
    expect(released).toEqual(["2026-12-11/ok.png"]);
  });

  test("synchronous releaseAttachmentFile does not invoke afterResponse", async () => {
    let afterCalls = 0;
    const released: string[] = [];

    const store = new SqliteStore(new Database(":memory:"), {
      releaseAttachmentFile: (path) => {
        released.push(path);
      },
      afterResponse: () => {
        afterCalls++;
      },
    });

    const n = await store.createNote("body", { path: "sync/release" });
    await store.addAttachment(n.id, "2026-12-11/sync.png", "image/png", undefined, OWNER);
    await store.deleteNote(n.id, OWNER);

    expect(released).toEqual(["2026-12-11/sync.png"]);
    expect(afterCalls).toBe(0);
  });
});
