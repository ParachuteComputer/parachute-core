// T-685 (round 5b, P1/P2): what an HTTP-only agent and an operator are told, at the door.
//
// - `GET /api` no longer says to page "until next_cursor is null" (it never is), lists the conformance check, and
//   names the migrate transform kinds; a migrate with no `transform.kind` names them in its hint, never "undefined".
// - `GET` on `/types/:name/conformance` or `/migrate` is 405 with `Allow: POST`.
// - `doctor` reports a record that breaks a type's enum as `schema_drift`.
// - An attachment `path` with a NUL byte or another control character is refused 400 `invalid_path`.
//
// Proved red by reverting each fix in packages/vault and rebuilding the candidate; the mutants `paging-until-null`,
// `migrate-hint-gone`, `schema-drift-gone` and `attachment-path-control-chars` do the same.
import { describe, expect, test } from "bun:test";
import { enc, operator, putType, runId } from "../lib.ts";

const R = runId("r5b").replace(/-/g, "").toLowerCase();
const op = operator();

describe("round 5b answers at the door (T-685)", () => {
  test("GET /api: paging stops on an empty page, conformance and the transform kinds are listed", async () => {
    const r = await op.get("?format=json");
    expect(r.status).toBe(200);
    const paging = String(r.body?.shapes?.paging ?? "");
    expect(paging).not.toMatch(/next_cursor`? is null/);
    expect(paging).toContain("Stop when a page comes back empty");
    const text = JSON.stringify(r.body);
    expect(text).toContain("/api/types/:name/conformance");
    for (const kind of ["to_string", "to_int", "to_number", "to_boolean", "rename", "remap", "set_default"]) expect(text).toContain(kind);
  });

  test("migrate without transform.kind is a 400 whose hint names the kinds; GET on migrate or conformance is 405 Allow: POST", async () => {
    const type = `${R}-mig`;
    expect((await putType(op, type, { fields: { n: { type: "string" } } })).status).toBe(200);
    const bad = await op.post(`/types/${enc(type)}/migrate`, { field: "n", transform: {} });
    expect(bad.status).toBe(400);
    expect(JSON.stringify(bad.body)).not.toContain("undefined");
    expect(String(bad.body?.hint ?? "")).toContain("to_string");
    for (const sub of ["conformance", "migrate"]) {
      const r = await op.get(`/types/${enc(type)}/${sub}`);
      expect({ sub, status: r.status, allow: r.headers.get("allow") }).toEqual({ sub, status: 405, allow: "POST" });
    }
  });

  test("doctor reports a record that breaks a type's enum as schema_drift", async () => {
    const type = `${R}-drift`;
    expect((await putType(op, type, { fields: { status: { type: "string" } } })).status).toBe(200);
    const made = await op.post("/records", { path: `${R}/drifted`, body: "x", types: [type], fields: { status: "limbo" } });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    expect((await putType(op, type, { fields: { status: { type: "string", enum: ["open", "done"] } } })).status).toBe(200);
    const doc = await op.get("/doctor");
    expect(doc.status).toBe(200);
    const drift = (doc.body?.findings ?? []).find((f: any) => f.type === "schema_drift" && f.subject === `${type}.status`);
    expect(drift, JSON.stringify(doc.body?.findings?.map((f: any) => f.type))).toBeDefined();
    expect(drift.detail).toContain(`${R}/drifted`);
  });

  test("an attachment path with a NUL byte or a control character is refused 400 invalid_path", async () => {
    const made = await op.post("/records", { path: `${R}/files`, body: "x" });
    expect(made.status).toBe(201);
    for (const path of ["2026-12-16/evil\u0000.png", "2026-12-16/bell\u0007.png"]) {
      const r = await op.post(`/records/${made.body.id}/attachments`, { path, mimeType: "image/png" });
      expect({ status: r.status, type: r.body?.error_type }).toEqual({ status: 400, type: "invalid_path" });
    }
  });
});
