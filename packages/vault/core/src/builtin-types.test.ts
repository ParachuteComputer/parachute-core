import { describe, expect, test } from "bun:test";
import {
  BUILTINS,
  ENGINE_APP_LEVEL,
  builtinOf,
  isBuiltinType,
  isLegacyParachuteName,
  isOldPlainPlatformName,
  isReservedParachuteName,
  pinnedTrustTypeForPath,
  reshape,
  scopeableBuiltinProblem,
  unshape,
  validateBuiltinRecord,
} from "./builtin-types.js";

describe("builtin-types registry & reshape (T-643 Phase 2)", () => {
  test("contains all 16 built-in types with exact names, classes, and audiences", () => {
    expect(BUILTINS.map((b) => b.type)).toEqual([
      "parachute/applet",
      "parachute/component",
      "parachute/bundle",
      "parachute/theme",
      "parachute/frame",
      "parachute/view",
      "parachute/skill",
      "parachute/settings",
      "parachute/applet-settings",
      "parachute/pointer",
      "parachute/receipt",
      "parachute/approval",
      "parachute/keys",
      "parachute/allowed",
      "parachute/held",
      "parachute/notification",
    ]);
    expect(builtinOf("parachute/view")?.cls).toBe("open");
    expect(builtinOf("parachute/notification")?.cls).toBe("open");
    expect(builtinOf("parachute/skill")?.cls).toBe("admin");
    expect(builtinOf("parachute/settings")?.singleton).toBe(true);
    expect(builtinOf("parachute/keys")?.singleton).toBe(true);
    expect(isBuiltinType("parachute/applet")).toBe(true);
    expect(isBuiltinType("pаrachute/applet")).toBe(false); // Cyrillic 'а' look-alike
    expect(isReservedParachuteName("PARACHUTE-foo")).toBe(true);
    expect(isLegacyParachuteName("parachute-bundle")).toBe(true);
    expect(isLegacyParachuteName("applet")).toBe(false);
    expect(isOldPlainPlatformName("applet")).toBe(true);
    expect(isOldPlainPlatformName("skill")).toBe(true);
  });

  test("scopeableBuiltinProblem refuses root parachute and shell/trust types, allows open/builder/admin", () => {
    expect(scopeableBuiltinProblem("parachute")).not.toBeNull();
    expect(scopeableBuiltinProblem("parachute/settings")).not.toBeNull();
    expect(scopeableBuiltinProblem("parachute/approval")).not.toBeNull();
    expect(scopeableBuiltinProblem("parachute-settings")).not.toBeNull();
    expect(scopeableBuiltinProblem("parachute/applet")).toBeNull();
    expect(scopeableBuiltinProblem("parachute/view")).toBeNull();
    expect(scopeableBuiltinProblem("parachute/skill")).toBeNull();
  });

  test("pinnedTrustTypeForPath matches exact and prefix trust paths case-insensitively", () => {
    expect(pinnedTrustTypeForPath("Parachute/Keys")).toBe("parachute/keys");
    expect(pinnedTrustTypeForPath("parachute/keys")).toBe("parachute/keys");
    expect(pinnedTrustTypeForPath("Parachute/Approvals/hub/v/rec")).toBe("parachute/approval");
    expect(pinnedTrustTypeForPath("Parachute/Allowed/hub/v/rec")).toBe("parachute/allowed");
    expect(pinnedTrustTypeForPath("Parachute/Approvals/")).toBeNull();
    expect(pinnedTrustTypeForPath("Parachute/Settings")).toBeNull();
  });

  test("reshape & unshape round-trip applet, bundle, settings, approval, allowed identically to App Phase 1", () => {
    const appletOld = {
      tags: ["applet", "pinned"],
      extension: "tsx",
      fields: {
        applet: {
          contract: 2,
          id: "reading-list",
          name: "Reading",
          access: [{ vault: "here", allow: [{ path: "Books/", verbs: ["read", "update"] }] }],
        },
        opens: [{ type: "book", path: "Books/" }],
        custom_note: "keep-me",
      },
    };
    const reshaped = reshape(appletOld);
    expect(reshaped.types).toEqual(["parachute/applet"]);
    expect(reshaped.tags).toEqual(["pinned"]);
    expect(reshaped.fields.slug).toBe("reading-list");
    expect(reshaped.fields.contract).toBe(2);
    expect(reshaped.fields.custom_note).toBe("keep-me");
    expect(reshaped.fields.applet).toBeUndefined();
    // Idempotent
    expect(reshape(reshaped)).toEqual(reshaped);
    // Round-trip via unshape
    const back = unshape(reshaped);
    expect(back.tags).toContain("applet");
    expect((back.fields.applet as any).id).toBe("reading-list");
    expect(back.fields.opens).toEqual([{ type: "book", path: "Books/" }]);
    expect(back.fields.custom_note).toBe("keep-me");

    // Settings renames & drops deprecated keys
    const settingsOld = {
      tags: ["parachute-settings"],
      fields: {
        parachute: {
          bundle: "uni",
          notNew: [{ vault: "uni", applet: "capture" }],
          hiddenVaults: ["archive"],
          bar: ["old-bar"],
          start: { vault: "uni" },
          app: "legacy",
        },
      },
    };
    const settingsNew = reshape(settingsOld);
    expect(settingsNew.types).toEqual(["parachute/settings"]);
    expect(settingsNew.fields).toEqual({
      bundle: "uni",
      not_new: [{ vault: "uni", applet: "capture" }],
      hidden_vaults: ["archive"],
    });

    // Carried Allow joins subject into 4-part pipe string and splits back cleanly
    const allowedOld = {
      tags: ["parachute-allowed"],
      fields: {
        allowed: {
          v: 1,
          subject: { hub: "https://h", vault: "uni", record: "r1", applet: "reading" },
          allowed: true,
          code: "abc",
          src: "def",
          asks: "ghi",
          runs: "sealed",
          from: "card",
          at: "2026-12-08T00:00:00.000Z",
        },
      },
    };
    const allowedNew = reshape(allowedOld);
    expect(allowedNew.types).toEqual(["parachute/allowed"]);
    expect(allowedNew.fields.subject).toBe("https://h|uni|r1|reading");
    expect((unshape(allowedNew).fields.allowed as any).subject).toEqual(allowedOld.fields.allowed.subject);

    // Approval extracts `d` tag as subject and keeps event untouched
    const ev = { id: "e1", kind: 30479, tags: [["d", "h|v|rec"]], content: "", sig: "s1" };
    const approvalNew = reshape({ tags: ["parachute-approval"], fields: { approval: ev } });
    expect(approvalNew.types).toEqual(["parachute/approval"]);
    expect(approvalNew.fields).toEqual({ subject: "h|v|rec", event: ev });
    expect(unshape(approvalNew).fields).toEqual({ approval: ev });
  });

  test("reshape puts clashing blob/top-level keys into parachute/held whole", () => {
    const clashing = {
      tags: ["parachute-bundle"],
      fields: {
        name: "Top Name",
        bundle: { contract: 1, id: "uni", name: "Blob Name" },
      },
    };
    const out = reshape(clashing);
    expect(out.types).toEqual(["parachute/held"]);
    expect(out.fields.was).toBe("parachute/bundle");
    expect(out.fields.why).toContain("bundle.name");
    expect(out.fields.bundle).toEqual(clashing.fields.bundle);
    expect(out.fields.name).toBe("Top Name");
  });

  test("reshape leaves plain user applet/component/view alone when lacking platform shape", () => {
    const userNote = { tags: ["applet"], extension: "md", fields: { notes: "about java applets" } };
    expect(reshape(userNote)).toEqual({ types: [], tags: ["applet"], fields: { notes: "about java applets" } });
    const userView = { types: ["view"], tags: [], fields: { panorama: "mountain" } };
    expect(reshape(userView, { isCoreViewPack: false })).toEqual(userView);
  });

  test("reshape converts core view pack and skills + skill subtypes", () => {
    const coreView = reshape(
      { types: ["view"], tags: [], fields: { kind: "board", lane_by: "status", query: '{"tag":"task","order_by":"updated_at","sort":"desc"}' } },
      { isCoreViewPack: true },
    );
    expect(coreView.types).toEqual(["parachute/view"]);
    expect(coreView.fields).toEqual({
      layout: "board",
      group: "status",
      sort: { by: "updated_at", dir: "desc" },
      where: [{ field: "tag", op: "eq", value: "task" }],
    });

    const subSkill = reshape(
      { types: ["playbook"], tags: ["draft"], fields: { description: "Playbook rule." } },
      { migrateSkills: true, skillSubtypes: new Set(["playbook"]) },
    );
    expect(subSkill.types).toEqual(["parachute/skill", "playbook"]);
    expect(subSkill.tags).toEqual(["draft"]);
  });

  test("validateBuiltinRecord reports exact nested paths, enforces trust closed top-level, near-name warns, and honors newer needs", () => {
    const bundle = builtinOf("parachute/bundle")!;
    const bad = validateBuiltinRecord(bundle, {
      contract: 1,
      slug: "uni",
      sources: [
        { vault: "uni", applet: "notes" },
        { vault: 42, applet: "bad" },
      ],
      everwhere: true, // near-name typo of everywhere
    });
    expect(bad.violations.some((v) => v.path === "sources[1].vault" && v.message.includes("expected a string"))).toBe(true);
    expect(bad.warnings.some((w) => w.code === "near_name" && w.field === "everwhere" && w.nearest === "everywhere")).toBe(true);

    // Trust record refuses undeclared top-level field
    const approval = builtinOf("parachute/approval")!;
    const badTrust = validateBuiltinRecord(approval, { subject: "h|v|r", event: { kind: 30479 }, sneak: 1 });
    expect(badTrust.violations.some((v) => v.path === "sneak" && v.reason === "unknown_key")).toBe(true);

    // Newer needs keeps unknown keys inside declared object with warning
    const future = validateBuiltinRecord(bundle, {
      contract: 1,
      slug: "uni",
      needs: ENGINE_APP_LEVEL + 5,
      live: { hub: "h", vault: "v", path: "p", future_key: true },
    });
    expect(future.violations).toEqual([]);
    expect(future.warnings.some((w) => w.code === "newer_needs")).toBe(true);
  });
});
