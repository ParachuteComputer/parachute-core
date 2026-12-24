import { describe, expect, test } from "bun:test";
import { hasDottedRoot, isNamespacedType, nsidToType, typeNameKind, typeToNsid } from "./type-names.js";

describe("type names", () => {
  test("which kind a name is", () => {
    const kinds: Record<string, string | null> = {
      person: "personal", "work/meeting": "personal", "work/v1.2": "personal", "Über/x": "personal",
      "parachute/applet": "builtin",
      "computer.parachute/contact": "namespaced", "dev.unforced.natal/chart": "namespaced", "dev.unforced.natal/chart/transit": "namespaced",
      "com.my-app.x1/a_b-c": "namespaced", "a.b/0": "namespaced",
      "v1.2": null, "dev.unforced": null, "dev.unforced/": null, "/a.b/c": "personal", ".dev/x": null, "dev./x": null, "dev..x/y": null,
      "Dev.unforced/x": null, "dev.unforced/Chart": null, "dev.unforced/a b": null, "dev.unforced/a//b": null, "dev.unforced/-a": null,
      "dev.-x/a": null, "dev.x-/a": null, "dev.un_forced/a": null, "1.2/a": null, "dev.ünforced/a": null, "dev.x/a.b": null, "dev.x/a\n": null,
    };
    for (const [name, kind] of Object.entries(kinds)) expect([name, typeNameKind(name)]).toEqual([name, kind as any]);
  });

  test("at most 128 characters, and 63 to a domain's label", () => {
    const named = (n: number) => `dev.x/${"a".repeat(n - 6)}`;
    expect([isNamespacedType(named(128)), isNamespacedType(named(129))]).toEqual([true, false]);
    expect([63, 64].map((n) => isNamespacedType(`dev.${"a".repeat(n)}/x`))).toEqual([true, false]);
  });

  test("a dotted first part is seen however the name is written", () => {
    for (const n of ["dev.x/a", "#dev.x/a", " # dev.x/a", "v1.2", "Dev.X/a"]) expect([n, hasDottedRoot(n)]).toEqual([n, true]);
    for (const n of ["dev/x.a", "#person", ""]) expect([n, hasDottedRoot(n)]).toEqual([n, false]);
  });

  test("a very long name with no dot is read once, not once for each character", () => {
    const start = performance.now();
    expect(hasDottedRoot("#".repeat(200_000))).toBe(false);
    expect(performance.now() - start).toBeLessThan(5_000); // backtracking took over a minute
  });

  test("to an NSID and back; a name with no NSID says so", () => {
    for (const [type, nsid] of [["computer.parachute/contact", "computer.parachute.contact"], ["dev.unforced.natal/chart", "dev.unforced.natal.chart"]] as const) {
      expect([typeToNsid(type), nsidToType(nsid)]).toEqual([nsid, type]);
    }
    for (const type of ["person", "parachute/applet", "dev.x/a/b", "dev.x/a-b", "dev.x/a_b", "dev.x/1a", "v1.2"]) expect([type, typeToNsid(type)]).toEqual([type, null]);
    for (const nsid of ["app.bsky.feed.getFeed", "contact", "dev.unforced", "", "dev.x/a.b", "dev.x."]) expect([nsid, nsidToType(nsid)]).toEqual([nsid, null]);
  });
});
