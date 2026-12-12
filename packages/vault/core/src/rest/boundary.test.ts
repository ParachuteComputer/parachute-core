/**
 * Mechanical import-boundary lint for `packages/vault/core/src/rest/`
 * (T-700 Pass 2 K-1a).
 *
 * Walks every non-test `.ts` file under `packages/vault/core/src/rest/` and
 * fails if ANY file imports from outside `packages/vault/core/src/` or imports
 * any Node/Bun built-in (`node:*`, `fs`, `path`, `bun:*`, etc.), so nothing
 * new in the shared REST layer ties it to the box. It checks each file's own
 * imports, not the engine files they pull in: several of those still import
 * `bun:sqlite` / `node:*` (as all of core does today).
 */

import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

const REST_DIR = import.meta.dir;
const CORE_SRC_DIR = resolve(REST_DIR, "..");
const LIVE_DIR = resolve(CORE_SRC_DIR, "live");

const NODE_BUILTINS = new Set<string>([
  ...builtinModules,
  ...builtinModules.map((m) => (m.startsWith("node:") ? m.slice(5) : `node:${m}`)),
]);

function walkTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkTsFiles(full));
    } else if (
      entry.isFile() &&
      entry.name.endsWith(".ts") &&
      !entry.name.endsWith(".test.ts") &&
      !entry.name.endsWith(".spec.ts")
    ) {
      out.push(full);
    }
  }
  return out.sort();
}

/**
 * Strip `//` and `/* ... *\/` comments while keeping string/template literals
 * intact so URLs like `"http://..."` or strings inside code aren't mangled.
 */
function stripComments(source: string): string {
  let out = "";
  let i = 0;
  while (i < source.length) {
    const ch = source[i]!;
    const next = source[i + 1];
    // Single- or double-quoted string literal
    if (ch === "'" || ch === '"') {
      const quote = ch;
      out += ch;
      i++;
      while (i < source.length) {
        const c = source[i]!;
        out += c;
        i++;
        if (c === "\\" && i < source.length) {
          out += source[i]!;
          i++;
        } else if (c === quote) {
          break;
        }
      }
      continue;
    }
    // Template literal (simple scan; preserves string content)
    if (ch === "`") {
      out += ch;
      i++;
      while (i < source.length) {
        const c = source[i]!;
        out += c;
        i++;
        if (c === "\\" && i < source.length) {
          out += source[i]!;
          i++;
        } else if (c === "`") {
          break;
        }
      }
      continue;
    }
    // Line comment
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < source.length && source[i] !== "\n") i++;
      continue;
    }
    // Block comment
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) {
        if (source[i] === "\n") out += "\n";
        i++;
      }
      i += 2;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

const transpiler = new Bun.Transpiler({ loader: "ts" });

/**
 * Extract every import/re-export specifier from a TypeScript file — covering
 * both runtime imports (via `Bun.Transpiler.scanImports`) and type-only /
 * dynamic / `require` imports (via regex over comment-stripped source).
 */
export function extractImportSpecifiers(source: string): string[] {
  const found = new Set<string>();

  for (const imp of transpiler.scanImports(source)) {
    found.add(imp.path);
  }

  const clean = stripComments(source);

  // Static `import ... from "x"`, `import type ... from "x"`, `export ... from "x"`, `export type ... from "x"`
  const fromRe = /\b(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)["']([^"']+)["']/g;
  for (const m of clean.matchAll(fromRe)) {
    if (m[1]) found.add(m[1]);
  }

  // Side-effect `import "x"`
  const sideEffectRe = /(?:^|[;\n])\s*import\s+["']([^"']+)["']/g;
  for (const m of clean.matchAll(sideEffectRe)) {
    if (m[1]) found.add(m[1]);
  }

  // Dynamic `import("x")` and TS type query `import("x").Foo`
  const dynamicRe = /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g;
  for (const m of clean.matchAll(dynamicRe)) {
    if (m[1]) found.add(m[1]);
  }

  // CommonJS `require("x")`
  const requireRe = /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g;
  for (const m of clean.matchAll(requireRe)) {
    if (m[1]) found.add(m[1]);
  }

  return [...found].sort();
}

export interface BoundaryViolation {
  file: string;
  specifier: string;
  reason: string;
}

/** Validate all imports in a single source string against the `core/src/` boundary. */
export function auditSourceImports(
  filePath: string,
  source: string,
  opts?: { checkTargetExists?: boolean },
): BoundaryViolation[] {
  const violations: BoundaryViolation[] = [];
  const relFile = relative(CORE_SRC_DIR, filePath);

  for (const spec of extractImportSpecifiers(source)) {
    if (spec === "bun" || spec.startsWith("bun:")) {
      violations.push({ file: relFile, specifier: spec, reason: "Bun built-in import is forbidden in workerd-safe core/src/rest/" });
      continue;
    }
    if (spec.startsWith("node:") || NODE_BUILTINS.has(spec)) {
      violations.push({ file: relFile, specifier: spec, reason: "Node built-in import is forbidden in workerd-safe core/src/rest/" });
      continue;
    }
    if (!spec.startsWith("./") && !spec.startsWith("../")) {
      violations.push({
        file: relFile,
        specifier: spec,
        reason: "non-relative package import is forbidden in core/src/rest/ (only relative imports inside packages/vault/core/src/ are allowed)",
      });
      continue;
    }
    const target = resolve(dirname(filePath), spec);
    const relTarget = relative(CORE_SRC_DIR, target);
    if (relTarget === "" || relTarget.startsWith("..") || isAbsolute(relTarget)) {
      violations.push({
        file: relFile,
        specifier: spec,
        reason: `import escapes packages/vault/core/src/ (resolves to ${relTarget})`,
      });
      continue;
    }
    if (opts?.checkTargetExists) {
      const candidates = [
        target,
        target.endsWith(".js") ? `${target.slice(0, -3)}.ts` : `${target}.ts`,
      ];
      if (!candidates.some((c) => existsSync(c))) {
        violations.push({
          file: relFile,
          specifier: spec,
          reason: `relative import target does not exist under packages/vault/core/src/ (${relTarget})`,
        });
      }
    }
  }

  return violations;
}

/**
 * Node/Bun globals that exist on the box but not on workerd. Matched as bare identifiers (not `x.process`) in
 * source with comments removed and string/template contents blanked, so prose like "Buffer too large" passes.
 */
const HOST_GLOBALS = [
  /(?<![.\w$])(?:Buffer|Bun|process|global|__dirname|__filename|setImmediate)(?![\w$])/,
  /(?<![.\w$])require\s*\(/,
  /\bimport\.meta\.(?:dir|dirname|file|filename|path|require|main)\b/,
];

function blankStrings(code: string): string {
  return code.replace(/'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|`(?:\\.|[^`\\])*`/g, (m) => m[0]! + m[0]!);
}

export function auditSourceGlobals(filePath: string, source: string): BoundaryViolation[] {
  const clean = blankStrings(stripComments(source));
  return HOST_GLOBALS.filter((re) => re.test(clean)).map((re) => ({
    file: relative(CORE_SRC_DIR, filePath),
    specifier: re.source,
    reason: "Node/Bun global is forbidden in workerd-safe core/src/rest/",
  }));
}

describe("core/src/rest/ and core/src/live/ import boundary (workerd safety)", () => {
  test("every non-test .ts file under core/src/rest/ imports only from inside core/src/ with zero Node/Bun built-ins", () => {
    const files = walkTsFiles(REST_DIR);
    expect(files.length).toBeGreaterThanOrEqual(5);

    const violations: BoundaryViolation[] = [];
    for (const file of files) {
      const source = readFileSync(file, "utf8");
      violations.push(...auditSourceImports(file, source, { checkTargetExists: true }));
      violations.push(...auditSourceGlobals(file, source));
    }

    expect(violations).toEqual([]);
  });

  // T-700 K-8: the MCP tag-scope wrappers (deny by default) live outside rest/ but are shared with Cloud the same way.
  test("core/src/mcp-scope.ts imports only from inside core/src/ with zero Node/Bun built-ins", () => {
    const file = join(CORE_SRC_DIR, "mcp-scope.ts");
    const source = readFileSync(file, "utf8");
    expect([...auditSourceImports(file, source, { checkTargetExists: true }), ...auditSourceGlobals(file, source)]).toEqual([]);
  });

  test("every non-test .ts file under core/src/live/ imports only from inside core/src/ with zero Node/Bun built-ins or host globals", () => {
    const files = walkTsFiles(LIVE_DIR);
    expect(files.length).toBeGreaterThanOrEqual(4);

    const violations: BoundaryViolation[] = [];
    for (const file of files) {
      const source = readFileSync(file, "utf8");
      violations.push(...auditSourceImports(file, source, { checkTargetExists: true }));
      violations.push(...auditSourceGlobals(file, source));
    }

    expect(violations).toEqual([]);
  });

  test("audit rejects Node/Bun built-ins, external packages, and imports escaping core/src/", () => {
    const fakeFile = join(REST_DIR, "example.ts");
    const cases: Array<{ name: string; code: string; expectedSpec: string }> = [
      { name: "bare fs", code: `import { readFileSync } from "fs";`, expectedSpec: "fs" },
      { name: "node:path", code: `import { join } from "node:path";`, expectedSpec: "node:path" },
      { name: "type-only bun:sqlite", code: `import type { Database } from "bun:sqlite";`, expectedSpec: "bun:sqlite" },
      { name: "dynamic bun:sqlite", code: `const m = await import("bun:sqlite");`, expectedSpec: "bun:sqlite" },
      { name: "TS import type query", code: `type D = import("bun:sqlite").Database;`, expectedSpec: "bun:sqlite" },
      { name: "require crypto", code: `const c = require("crypto");`, expectedSpec: "crypto" },
      { name: "escape to vault/src", code: `import { readVaultConfig } from "../../../src/config.ts";`, expectedSpec: "../../../src/config.ts" },
      { name: "re-export escaping core/src", code: `export { handleNotes } from "../../../src/routes.ts";`, expectedSpec: "../../../src/routes.ts" },
      { name: "bare external package", code: `import { decodeJwt } from "jose";`, expectedSpec: "jose" },
    ];

    for (const c of cases) {
      const v = auditSourceImports(fakeFile, c.code);
      expect(v.length, `expected violation for ${c.name}`).toBeGreaterThan(0);
      expect(v[0]!.specifier).toBe(c.expectedSpec);
    }

    // Allowed relative imports inside core/src/ and comments mentioning forbidden modules pass cleanly.
    const okCode = `
      // Not an import: import { readFileSync } from "fs";
      /* Also not an import: import type { Database } from "bun:sqlite"; */
      import type { Store } from "../types.js";
      import { json } from "./json.js";
      export const x = "http://localhost/fs";
    `;
    expect(auditSourceImports(fakeFile, okCode)).toEqual([]);

    expect(auditSourceGlobals(fakeFile, `const n = Buffer.byteLength(s, "utf8");`).length).toBe(1);
    expect(auditSourceGlobals(fakeFile, `const v = process.env.X;`).length).toBe(1);
    for (const bad of [`const { env } = process;`, `Bun["file"](p);`, `const d = import.meta.dir;`, `setImmediate(f);`]) {
      expect(auditSourceGlobals(fakeFile, bad).length, bad).toBe(1);
    }
    for (const ok of [
      `// Buffer.byteLength used to be here\nconst n = 1;`,
      `throw new Error("Buffer too large for process.");`,
      `const k = opts.process.kind;`,
      `const t = \`run process now\`;`,
    ]) {
      expect(auditSourceGlobals(fakeFile, ok), ok).toEqual([]);
    }
  });
});
