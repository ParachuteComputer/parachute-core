// Surface: a device-chosen id (T-679, offline applets). An app that saves a record offline picks its `id` (a ULID)
// and `created_at` there, so later queued actions can name the record at once, and a create resent after a lost
// answer can never make a second record: it is refused 409 `id_conflict`, and the app reads the id to confirm.
// Every door must take the same ids, refuse the same malformed ones (400) and answer a taken one the same way.
import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { door, enc, fp, refusal, rest, runId } from "./_door.ts";

const api = rest("write");
const is09 = door().release.startsWith("0.9");

/** A ULID, made here as a device makes one: 10 characters of time, 16 of randomness, Crockford base32. */
function ulid(): string {
  const A = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
  let t = Date.now();
  let time = "";
  for (let i = 0; i < 10; i++) {
    time = A[t % 32] + time;
    t = Math.floor(t / 32);
  }
  return time + [...randomBytes(16)].map((b) => A[b % 32]).join("");
}

const WHEN = "2026-11-30T08:15:00.000Z";

describe("a device-chosen id", () => {
  test("a create keeps the id and created_at it was given, single or batch, and reads back by that id", async () => {
    const base = runId("ids");
    const [one, a, b] = [ulid(), ulid(), ulid()];
    const made = await api.post("/notes", { id: one, created_at: WHEN, content: "saved offline", path: `${base}/one` });
    expect(made.status).toBe(201);
    expect(made.body.id).toBe(one);
    expect(made.body.createdAt).toBe(WHEN);
    const batch = await api.post("/notes", { notes: [{ id: a, created_at: WHEN, content: "a", path: `${base}/a` }, { id: b, content: "b", path: `${base}/b` }] });
    expect(batch.status).toBe(201);
    expect(batch.body.map((n: { id: string }) => n.id)).toEqual([a, b]);
    const got = await api.get(`/notes/${one}`);
    expect(got.status).toBe(200);
    expect([got.body.id, got.body.createdAt, got.body.content]).toEqual([one, WHEN, "saved offline"]);
    fp("ids/create.keeps", { id: made.body.id === one, created_at: made.body.createdAt === WHEN, batch: batch.status, read: got.status });
  });

  test.skipIf(!is09)("the record door keeps them too", async () => {
    const id = ulid();
    const made = await api.post("/records", { id, created_at: WHEN, body: "from the record door", path: `${runId("ids")}/rec` });
    expect(made.status).toBe(201);
    expect(made.body.id).toBe(id);
    const got = await api.get(`/records/${id}`);
    expect(got.status).toBe(200);
    expect([got.body.id, got.body.createdAt, got.body.body]).toEqual([id, WHEN, "from the record door"]);
    fp("ids/records.keeps", { id: got.body.id === id, created_at: got.body.createdAt === WHEN });
  });

  test("a resent create is refused 409 id_conflict, naming only the id, and the record is untouched", async () => {
    const base = runId("ids");
    const id = ulid();
    const body = { id, created_at: WHEN, content: "first", path: `${base}/first`, tags: ["kept"] };
    expect((await api.post("/notes", body)).status).toBe(201);
    const before = (await api.get(`/notes/${id}`)).body;
    const again = await api.post("/notes", body);
    expect(again.status).toBe(409);
    expect(again.body.error_type).toBe("id_conflict");
    expect(again.body.id).toBe(id);
    expect(again.text).not.toContain(base);
    fp("ids/refusal.resent", refusal(again));
    // In a batch: all or nothing, so the batch's new record is not made either.
    const batch = await api.post("/notes", { notes: [{ content: "new", path: `${base}/new` }, { id, content: "second" }] });
    expect(batch.status).toBe(409);
    expect(batch.body.error_type).toBe("id_conflict");
    expect((await api.get(`/notes/${enc(`${base}/new`)}`)).status).toBe(404);
    const twice = ulid();
    const inOne = await api.post("/notes", { notes: [{ id: twice, content: "a" }, { id: twice, content: "b" }] });
    expect(inOne.status).toBe(409);
    expect(inOne.body.error_type).toBe("id_conflict");
    expect((await api.get(`/notes/${twice}`)).status).toBe(404);
    if (is09) {
      const rec = await api.post("/records", { id, body: "second" });
      expect(rec.status).toBe(409);
      fp("ids/refusal.resent.records", refusal(rec));
    }
    expect((await api.get(`/notes/${id}`)).body).toEqual(before);
  });

  test("created_at is kept as the door stamps its own times (UTC, milliseconds), so records sort by it as text", async () => {
    const base = runId("ids");
    for (const [when, kept] of [
      ["2026-11-30T10:15:00+02:00", "2026-11-30T08:15:00.000Z"],
      ["2026-11-30", "2026-11-30T00:00:00.000Z"],
      ["2026-11-30 08:15:00", "2026-11-30T08:15:00.000Z"],
    ]) {
      const r = await api.post("/notes", { id: ulid(), created_at: when, content: when, path: `${base}/${when.replace(/[^0-9]/g, "")}` });
      expect(r.status, when).toBe(201);
      expect(r.body.createdAt).toBe(kept);
    }
    const none = await api.post("/notes", { id: null, created_at: null, content: "null means none", path: `${base}/none` });
    expect(none.status).toBe(201);
    expect(none.body.id).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
  });

  test("if_exists: a resend with its own id and path is answered by its record; another record's path is path_conflict", async () => {
    const base = runId("ids");
    const id = ulid();
    const body = { id, content: "first", path: `${base}/upsert`, if_exists: "ignore" };
    expect((await api.post("/notes", body)).status).toBe(201);
    const again = await api.post("/notes", body);
    expect(again.status).toBe(201);
    expect([again.body.id, again.body.existed]).toEqual([id, true]);
    const other = await api.post("/notes", { ...body, id: ulid() });
    expect(other.status).toBe(409);
    expect(other.body.error_type).toBe("path_conflict");
  });

  test("a malformed id or created_at is refused 400, and nothing is made", async () => {
    const base = runId("ids");
    for (const id of ["", "note-1", "01jf3q8z9x4k7m2n5p6r8t0v1w", "8ZZZZZZZZZZZZZZZZZZZZZZZZZ", "../../etc/passwdAAAAAAAAAA", "1' OR '1'='1--AAAAAAAAAAAA", 42]) {
      const r = await api.post("/notes", { id, content: "x", path: `${base}/bad-id` });
      expect(r.status, JSON.stringify(id)).toBe(400);
      expect(r.body.error_type).toBe("invalid_id");
    }
    fp("ids/refusal.id", refusal(await api.post("/notes", { id: "note-1", content: "x", path: `${base}/bad-id` })));
    for (const when of ["yesterday", "2026-02-30", "2026-11-30T25:00:00Z", 1733800000000]) {
      const r = await api.post("/notes", { id: ulid(), created_at: when, content: "x", path: `${base}/bad-time` });
      expect(r.status, JSON.stringify(when)).toBe(400);
      expect(r.body.error_type).toBe("invalid_created_at");
    }
    fp("ids/refusal.created_at", refusal(await api.post("/notes", { created_at: "yesterday", content: "x", path: `${base}/bad-time` })));
    for (const p of ["bad-id", "bad-time"]) expect((await api.get(`/notes/${enc(`${base}/${p}`)}`)).status).toBe(404);
  });
});
