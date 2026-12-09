import { describe, test, expect } from "bun:test";
import { shapeHintsFor, attachShapeHints } from "./shape-hints.ts";

// Made-up records only.
const bare = { id: "01A", path: null, tags: ["book"] };

describe("shapeHintsFor", () => {
  test("a record with no path gets a no_path hint that names its id and the call", () => {
    const h = shapeHintsFor(bare);
    expect(h).toHaveLength(1);
    expect(h[0]!.code).toBe("no_path");
    expect(h[0]!.message).toContain('update-record {id: "01A", path:');
  });
  test("a blank path counts as no path; a real one gets nothing", () => {
    expect(shapeHintsFor({ ...bare, path: "  " })).toHaveLength(1);
    expect(shapeHintsFor({ ...bare, path: "Books/Piranesi" })).toEqual([]);
  });
  test("the server's own records (parachute/skill, parachute/applet, template) get nothing", () => {
    for (const t of ["parachute/skill", "parachute/applet", "template"]) expect(shapeHintsFor({ ...bare, tags: [t] })).toEqual([]);
  });
});

describe("attachShapeHints", () => {
  test("adds to a single note's warnings, keeping the ones already there", () => {
    const out = attachShapeHints({ ...bare, warnings: [{ code: "x", message: "m" }] }) as { warnings: { code: string }[] };
    expect(out.warnings.map((w) => w.code)).toEqual(["x", "no_path"]);
  });
  test("a note with a path, or one an if_exists: ignore returned (existed: true), is left as it was", () => {
    const filed = { ...bare, path: "Books/A" };
    expect(attachShapeHints(filed)).toEqual(filed);
    const hit = { ...bare, existed: true };
    expect(attachShapeHints(hit)).toEqual(hit);
  });
  test("an array and a {notes: [...]} batch are handled note by note", () => {
    const filed = { id: "02B", path: "Books/B", tags: [] };
    const arr = attachShapeHints([bare, filed]) as { warnings?: unknown[] }[];
    expect(arr[0]!.warnings).toHaveLength(1);
    expect(arr[1]!.warnings).toBeUndefined();
    const batch = attachShapeHints({ notes: [bare, filed] }) as { notes: { warnings?: unknown[] }[] };
    expect(batch.notes[0]!.warnings).toHaveLength(1);
    expect(batch.notes[1]!.warnings).toBeUndefined();
  });
  test("something that isn't a note passes through", () => {
    expect(attachShapeHints({ ok: true })).toEqual({ ok: true });
    expect(attachShapeHints(null)).toBeNull();
  });
});
