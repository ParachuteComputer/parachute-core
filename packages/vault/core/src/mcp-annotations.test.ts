// T-456, T-573: every vault MCP tool carries all four boolean hints and a human-readable title.
import { describe, expect, test } from "bun:test";
import { BY_LEVEL, TOOL_ANNOTATIONS, TOOL_TITLES, toolAnnotations, toolTitle } from "./mcp-annotations.ts";
import { TOOL_ORDER } from "./mcp-short.ts";

describe("mcp-annotations (T-456, T-573)", () => {
  test("every tool in TOOL_ANNOTATIONS and TOOL_ORDER has a human-readable title and all four boolean hints", () => {
    for (const name of TOOL_ORDER) {
      expect(TOOL_TITLES[name], `${name} in TOOL_TITLES`).toBeString();
      expect(TOOL_ANNOTATIONS[name], `${name} in TOOL_ANNOTATIONS`).toBeDefined();
    }
    for (const [name, ann] of Object.entries(TOOL_ANNOTATIONS)) {
      expect(ann.title.trim().length, `${name} non-empty title`).toBeGreaterThan(0);
      expect(ann.title, `${name} title differs from raw name`).not.toBe(name);
      expect(typeof ann.readOnlyHint).toBe("boolean");
      expect(typeof ann.destructiveHint).toBe("boolean");
      expect(typeof ann.idempotentHint).toBe("boolean");
      expect(typeof ann.openWorldHint).toBe("boolean");
    }
  });

  test("toolAnnotations preserves title across levels and describes flag, and humanizes unknown names", () => {
    for (const [name, overrides] of Object.entries(BY_LEVEL)) {
      for (const [level, ann] of Object.entries(overrides)) {
        expect(ann?.title, `${name}@${level}`).toBe(TOOL_TITLES[name]!);
      }
    }
    expect(toolAnnotations("vault-info", "read")).toEqual({
      title: "Vault info",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
    expect(toolAnnotations("vault-info", "write")).toEqual({
      title: "Vault info",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
    expect(toolAnnotations("vault-info", "admin")).toEqual({
      title: "Vault info",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
    expect(toolAnnotations("update-vault", "admin")).toEqual({
      title: "Update vault",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    });
    expect(toolAnnotations("attachment-url", "read").title).toBe("Attachment upload/download URL");
    expect(toolAnnotations("attachment-url", "write").title).toBe("Attachment upload/download URL");

    const unknown = toolAnnotations("custom-vault-action", "write");
    expect(unknown.title).toBe("Custom vault action");
    expect(unknown.readOnlyHint).toBe(false);
    expect(unknown.destructiveHint).toBe(true);
    expect(toolTitle("query-records")).toBe("Query records");
    expect(toolTitle("custom_tool")).toBe("Custom tool");
  });
});
