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
  scrubTagCountsForPrivateTags,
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
    const allowed = await expandTokenTagScope(store, ["project"], null, host);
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
      await expandTokenTagScope(store, ["project"], null, host),
      expandTokenTagScopeNow(store, ["project"], null, host),
    ]) {
      expect(allowed).not.toBeNull();
      expect(scopeDeniesAll(allowed)).toBe(false);
      expect(noteWithinTagScope({ id: "1", content: "", createdAt: "", tags: ["project"] }, allowed, ["project"])).toBe(true);
      expect(noteWithinTagScope({ id: "2", content: "", createdAt: "", tags: ["project", "capture"] }, allowed, ["project"])).toBe(false);
    }
  });

  test("a root names every tag and type under it by `/`", async () => {
    const store = new SqliteStore(new Database(":memory:"));
    for (const name of ["dev.example.app/thing", "dev.example.apple/thing", "dev.example.app/secret"]) await store.upsertTagRecord(name, { kind: "type" });
    const host: PrivateTagsHost = { vaultName: "demo", privateTags: () => ({ state: "none" }) };
    for (const allowed of [
      await expandTokenTagScope(store, ["dev.example.app"], null, host),
      expandTokenTagScopeNow(store, ["dev.example.app"], null, host),
    ]) {
      expect([...allowed!].sort()).toEqual(["dev.example.app", "dev.example.app/secret", "dev.example.app/thing"]);
    }
  });

  test("a name under a root whose parent, at any depth, is outside the key's reach stays out: reading it would name that parent", async () => {
    const store = new SqliteStore(new Database(":memory:"));
    for (const [name, parent] of [["journal"], ["recipe"], ["recipe/base"], ["recipe/soup", "recipe/base"], ["recipe/diary", "journal"], ["recipe/diary/old", "recipe/diary"]] as const) {
      await store.upsertTagRecord(name!, { kind: "type", ...(parent && { parent_names: [parent] }) });
    }
    const host: PrivateTagsHost = { vaultName: "demo", privateTags: () => ({ state: "none" }) };
    expect([...(await expandTokenTagScope(store, ["recipe"], null, host))!].sort()).toEqual(["recipe", "recipe/base", "recipe/soup"]);
  });

  test("a count leaves out records of a subtype the key can't reach", async () => {
    const store = new SqliteStore(new Database(":memory:"));
    await store.upsertTagRecord("recipe/soup", { kind: "type" });
    await store.upsertTagRecord("broth", { kind: "type", parent_names: ["recipe/soup"] });
    await store.createNote("a", { tags: ["recipe/soup"] });
    await store.createNote("b", { tags: ["broth"] });
    await store.createNote("c", { tags: ["broth", "recipe/stew"] }); // reached by its other name
    const allowed = await expandTokenTagScope(store, ["recipe"], null, { vaultName: "demo", privateTags: () => ({ state: "none" }) });
    const listed = (await store.listTypes()).filter((t) => t.name === "recipe/soup");
    expect(listed).toMatchObject([{ count: 1, expanded_count: 3 }]);
    expect(await scrubTagCountsForPrivateTags(store, listed, allowed)).toMatchObject([{ count: 1, expanded_count: 2 }]);
    // Held to a folder too, a type reached by its name counts only what is in it.
    await store.createNote("d", { tags: ["recipe/soup"], path: "Food/d" });
    await store.createNote("e", { tags: ["broth", "recipe/stew"], path: "Food/e" });
    await store.createNote("f", { tags: ["broth"], path: "Food/f" });
    const inFood = await expandTokenTagScope(store, ["recipe"], ["Food/"], { vaultName: "demo", privateTags: () => ({ state: "none" }) });
    const now = (await store.listTypes()).filter((t) => t.name === "recipe/soup");
    expect(await scrubTagCountsForPrivateTags(store, now, inFood)).toMatchObject([{ count: 1, expanded_count: 2 }]);
  });

  test("state: invalid fails closed for both async and sync expansion", async () => {
    const store = new SqliteStore(new Database(":memory:"));
    const host: PrivateTagsHost = {
      vaultName: "broken",
      privateTags: () => ({ state: "invalid" }),
    };

    expect(resolvePrivateTags(host).ok).toBe(false);
    for (const allowed of [
      await expandTokenTagScope(store, ["project"], null, host),
      expandTokenTagScopeNow(store, ["project"], null, host),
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

    const emptyNullBody = await parseJsonBody(new Request("http://localhost/test", { method: "POST" }));
    expect(emptyNullBody.ok).toBe(false);
    if (!emptyNullBody.ok) {
      expect(emptyNullBody.response.status).toBe(400);
      expect(((await emptyNullBody.response.json()) as any).error_type).toBe("invalid_json");
    }

    const emptyStringBody = await parseJsonBody(new Request("http://localhost/test", { method: "POST", body: "" }));
    expect(emptyStringBody.ok).toBe(false);
    if (!emptyStringBody.ok) {
      expect(emptyStringBody.response.status).toBe(400);
      expect(((await emptyStringBody.response.json()) as any).error_type).toBe("invalid_json");
    }
  });

  test("parseJsonBody enforces MAX_JSON_BODY_BYTES via streaming counting reader without buffering past the cap", async () => {
    const encoder = new TextEncoder();
    const chunkSize = 256 * 1024; // 256 KiB

    function makeOversizedJsonStream(totalPayloadBytes: number) {
      const prefix = encoder.encode('{"content":"');
      const suffix = encoder.encode('"}');
      const fillBytes = totalPayloadBytes - prefix.byteLength - suffix.byteLength;
      const fillChunk = new Uint8Array(chunkSize).fill(0x61); // 'a'
      let sent = 0;
      let state: "prefix" | "fill" | "suffix" | "done" = "prefix";
      let bytesPulled = 0;
      let cancelled = false;

      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (state === "prefix") {
            state = "fill";
            bytesPulled += prefix.byteLength;
            controller.enqueue(prefix);
            return;
          }
          if (state === "fill") {
            const remaining = fillBytes - sent;
            if (remaining <= 0) {
              state = "suffix";
            } else {
              const n = Math.min(chunkSize, remaining);
              const slice = n === chunkSize ? fillChunk : fillChunk.subarray(0, n);
              sent += n;
              bytesPulled += slice.byteLength;
              controller.enqueue(slice);
              if (sent >= fillBytes) state = "suffix";
              return;
            }
          }
          if (state === "suffix") {
            state = "done";
            bytesPulled += suffix.byteLength;
            controller.enqueue(suffix);
            controller.close();
          }
        },
        cancel() {
          cancelled = true;
        },
      });

      return { stream, stats: () => ({ bytesPulled, cancelled }) };
    }

    // 1. Chunked / no Content-Length stream well over MAX_JSON_BODY_BYTES (20 MiB):
    //    must reject 413 payload_too_large and stop pulling once the cap is crossed.
    const noHeader = makeOversizedJsonStream(MAX_JSON_BODY_BYTES * 2);
    const noHeaderRes = await parseJsonBody(
      new Request("http://localhost/test", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: noHeader.stream,
      }),
    );
    expect(noHeaderRes.ok).toBe(false);
    if (!noHeaderRes.ok) {
      expect(noHeaderRes.response.status).toBe(413);
      const body = (await noHeaderRes.response.json()) as any;
      expect(body.error_type).toBe("payload_too_large");
      expect(body.limit).toBe(MAX_JSON_BODY_BYTES);
      expect(body.got).toBeGreaterThan(MAX_JSON_BODY_BYTES);
    }
    const noHeaderStats = noHeader.stats();
    expect(noHeaderStats.cancelled).toBe(true);
    // Allow at most a small read-ahead (e.g. 2 chunks) from ReadableStream's internal queue, well below 2x cap.
    expect(noHeaderStats.bytesPulled).toBeLessThanOrEqual(MAX_JSON_BODY_BYTES + chunkSize * 2);

    // 2. Forged small Content-Length with an oversized stream: must NOT trust the header.
    const forged = makeOversizedJsonStream(MAX_JSON_BODY_BYTES * 2);
    const forgedRes = await parseJsonBody(
      new Request("http://localhost/test", {
        method: "POST",
        headers: { "content-type": "application/json", "content-length": "16" },
        body: forged.stream,
      }),
    );
    expect(forgedRes.ok).toBe(false);
    if (!forgedRes.ok) {
      expect(forgedRes.response.status).toBe(413);
      const body = (await forgedRes.response.json()) as any;
      expect(body.error_type).toBe("payload_too_large");
      expect(body.limit).toBe(MAX_JSON_BODY_BYTES);
    }
    const forgedStats = forged.stats();
    expect(forgedStats.cancelled).toBe(true);
    expect(forgedStats.bytesPulled).toBeLessThanOrEqual(MAX_JSON_BODY_BYTES + chunkSize * 2);

    // 3. Exact boundary: MAX_JSON_BODY_BYTES succeeds; MAX_JSON_BODY_BYTES + 1 fails 413.
    const exact = makeOversizedJsonStream(MAX_JSON_BODY_BYTES);
    const exactRes = await parseJsonBody(
      new Request("http://localhost/test", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: exact.stream,
      }),
    );
    expect(exactRes.ok).toBe(true);
    if (exactRes.ok) {
      expect(exactRes.body.content.length).toBe(MAX_JSON_BODY_BYTES - '{"content":""}'.length);
    }

    const oneOver = makeOversizedJsonStream(MAX_JSON_BODY_BYTES + 1);
    const oneOverRes = await parseJsonBody(
      new Request("http://localhost/test", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: oneOver.stream,
      }),
    );
    expect(oneOverRes.ok).toBe(false);
    if (!oneOverRes.ok) {
      expect(oneOverRes.response.status).toBe(413);
      expect(((await oneOverRes.response.json()) as any).got).toBe(MAX_JSON_BODY_BYTES + 1);
    }

    // 4. Multi-byte UTF-8 sequence split across stream chunks decodes intact.
    const utf8Bytes = encoder.encode(JSON.stringify({ text: "Grüße 東京 🪂" }));
    const emojiStart = utf8Bytes.indexOf(0xf0); // 4-byte UTF-8 start for 🪂
    expect(emojiStart).toBeGreaterThan(0);
    const splitStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(utf8Bytes.subarray(0, emojiStart + 2));
        controller.enqueue(utf8Bytes.subarray(emojiStart + 2));
        controller.close();
      },
    });
    const splitRes = await parseJsonBody(
      new Request("http://localhost/test", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: splitStream,
      }),
    );
    expect(splitRes).toEqual({ ok: true, body: { text: "Grüße 東京 🪂" } });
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
