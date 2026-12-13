// The applet code check (T-721 Phase 1): what the Parachute app's compiler and frame would say of an applet's code,
// said before anyone opens it. Each rule here is a parser over code, so it is held by unit tests; the write replies,
// `check-applet` and `POST /api/applets/check` are held in applet-check.test.ts.
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { checkAppletCode, MAX_CODE_CHARS, PARACHUTE_EXPORTS } from "./applet-code-check.ts";
import { APPLET_PART_NAMES, APPLET_PARTS } from "./applet-parts.generated.ts";
import { checkAppletRecord } from "./applet-record.ts";
import { APPLET_EXAMPLE, APPLET_EXAMPLE_CODE, PROJECTS_EXAMPLE_CODE, RUNS_EXAMPLE_CODE } from "./build-recipes.ts";

const GOOD = `import { useState } from "react";
import { Page, List, Button, type Queued } from "parachute";

export default function Board() {
  const [n, setN] = useState(0);
  return <Page title="Board"><List rows={[]} /><Button onClick={() => setN(n + 1)}>Add</Button></Page>;
}
`;
const check = (body: string, extension = "tsx", files?: { name: string; extension: string; body: string }[]) =>
  checkAppletCode({ body, extension, ...(files ? { files } : {}) });
const said = (r: { errors: string[] }) => r.errors.join(" | ");

describe("a TSX applet the app would run", () => {
  test("has no errors or warnings, and lists what it imports", () => {
    const r = check(GOOD);
    expect(r).toEqual({ errors: [], warnings: [], imports: ["react/jsx-runtime", "react", "parachute"], bytes: GOOD.length });
  });

  test("a default export by re-export, a namespace import of real parts, a default kit import and yaml pass", () => {
    expect(check(`export { default } from "./main";\nimport "./main";`, "tsx").errors.filter((e) => !e.includes("./main"))).toEqual([]);
    expect(check(`import * as P from "parachute";\nexport default () => <P.Page title="x"><P.Empty>none</P.Empty></P.Page>;`).errors).toEqual([]);
    expect(check(`import kit, { Page } from "parachute";\nimport { parse } from "yaml";\nexport default () => <Page title={String(parse("a: 1").a)}>{kit.toast ? "y" : "n"}</Page>;`).errors).toEqual([]);
    expect(check(`import Room from "component:room";\nexport default () => <Room />;`).errors).toEqual([]);
  });

  test("bytes are UTF-8 bytes", () => {
    expect(check(`export default () => "é";`).bytes).toBe(new TextEncoder().encode(`export default () => "é";`).byteLength);
  });
});

describe("what keeps an applet from running is an error", () => {
  test("a syntax error says the line and column, and shows the line", () => {
    const r = check(`import { Page } from "parachute";\nexport default function A() {\n  return <Page title="x">\n}\n`);
    expect(r.errors).toHaveLength(1);
    expect(r.errors[0]).toMatch(/^the code doesn't compile: Unexpected token at line 4, column 1/);
    const typo = check(`const a = ;\nexport default () => null;`);
    expect(typo.errors[0]).toMatch(/line 1, column 11: "const a = ;"/);
  });

  test("TypeScript in a .jsx applet doesn't compile, as in the app", () => {
    expect(said(check(`const a: number = 1;\nexport default () => a;`, "jsx"))).toMatch(/doesn't compile/);
    expect(check(`const a: number = 1;\nexport default () => a;`, "tsx").errors).toEqual([]);
  });

  test("no default export", () => {
    expect(said(check(`import { Page } from "parachute";\nexport function Board() { return <Page title="x" />; }`))).toMatch(/has no default export/);
    expect(check(`export default function Board() { return null; }`).errors).toEqual([]);
  });

  test("an npm package no applet has, with what to use instead", () => {
    const r = check(`import { Plus } from "lucide-react";\nimport _ from "lodash";\nimport axios from "axios";\nexport default () => <Plus onClick={() => axios.get(_.head([]))} />;`);
    expect(r.errors).toHaveLength(3);
    expect(r.errors[0]).toMatch(/imports "lucide-react", which no applet has: an applet may import only react, react-dom, react-dom\/client, react\/jsx-runtime, parachute, yaml/);
    expect(r.errors[0]).toMatch(/instead, draw with the kit's parts/);
    expect(r.errors[2]).toMatch(/"axios".*services\.fetch/);
    expect(r.imports).toEqual(["react/jsx-runtime", "lucide-react", "lodash", "axios"]);
  });

  test("an import in a comment or a string is no import; one the compiler drops (types only) is none either", () => {
    expect(check(`// import x from "lodash";\nconst s = 'import y from "axios"';\nexport default () => s;`).errors).toEqual([]);
    expect(check(`import type { Thing } from "some-types";\nexport default (p: Thing) => null;`).errors).toEqual([]);
  });

  test("a relative import that isn't a file of its own", () => {
    expect(said(check(`import { x } from "../shared";\nexport default () => x;`))).toMatch(/"\.\.\/shared": a file of its own is "\.\/name"/);
    expect(said(check(`import x from "component:Bad_Id";\nexport default () => x;`))).toMatch(/component "component:Bad_Id": an id is short kebab-case/);
  });

  test("a part \"parachute\" hasn't got, named or through a namespace, with the part to use", () => {
    const r = check(`import { Page, Modal, Spinner as Spin, type Queued } from "parachute";\nexport default () => <Page title="x"><Modal /><Spin /></Page>;`);
    expect(r.errors).toHaveLength(2);
    expect(r.errors[0]).toMatch(/takes "Modal" from "parachute", which has no such part or call.*use `Drawer`/);
    expect(r.errors[1]).toMatch(/"Spinner".*use `Loading`/);
    expect(said(check(`import * as P from "parachute";\nexport default () => <P.Tooltip />;`))).toMatch(/"Tooltip".*parts catalogue/);
    // a default import is the whole kit, and what is read through it is followed
    expect(said(check(`import kit, { Page } from "parachute";\nexport default () => <Page title={kit.Modal ? "a" : "b"}><kit.Card /></Page>;`))).toMatch(/"Modal"/);
    expect(check(`import kit from "parachute";\nexport default () => <kit.Page title="x"><kit.Card /></kit.Page>;`).errors).toEqual([]);
    // a use only inside a template's \${…} counts; a lone backtick in a comment or a regex hides nothing after it
    expect(said(check(`import { Page, formatDate } from "parachute";\nexport default ({ d }: { d: Date }) => <Page title="x"><p>{\`Due \${formatDate(d)}\`}</p></Page>;`))).toMatch(/"formatDate"/);
    expect(said(check(`import { Page, Spinner } from "parachute"; // press the \` key\nconst tick = /\`/;\nexport default () => <Page title={\`x\`}><Spinner /></Page>;`))).toMatch(/"Spinner"/);
    // a regex after `=>` or `throw` is a regex, and `i++ / 2` divides: a quote in either hides nothing
    expect(said(check('import { Page, Spinner } from "parachute";\nconst q = (s: string) => /`/.test(s);\nconst t = `x`;\nexport default () => <Page title={t}><Spinner /></Page>;'))).toMatch(/"Spinner"/);
    expect(said(check('import { Page, Spinner } from "parachute";\nfunction F({ s }: { s: string }) { if (!s) throw /\'/; return <Spinner />; }\nexport default () => <Page title="x"><F s="a" /></Page>;'))).toMatch(/"Spinner"/);
    expect(said(check('import * as P from "parachute";\nlet i = 0;\nconst h = i++ / 2; const w = <P.Tooltip />;\nexport default () => <P.Page title="x">{w}{h}</P.Page>;'))).toMatch(/"Tooltip"/);
    expect(said(check('import { Page, Modal } from "parachute";\nexport default function A() { const s = "x"; if (s) /"/.test(s); return <Modal />; }'))).toMatch(/"Modal"/);
    expect(said(check('import * as P from "parachute";\nconst a = [1, 2];\nconst h = a.with(0, 4) / 2; const w = <P.Tooltip />;\nexport default () => <P.Page title="x">{w}{h}</P.Page>;'))).toMatch(/"Tooltip"/);
    // `import type { … }` names types, which the compiler drops
    expect(check(`import type { Whatever } from "parachute";\nexport default (p: Whatever) => null;`).errors).toEqual([]);
  });

  test("a word in JSX text or a string is no part; an import nothing uses is dropped by the compiler, as in the app", () => {
    expect(check(`import * as P from "parachute";\nexport default function A() { return <P.Page title="x"><p>P.S. thanks</p></P.Page>; }`).errors).toEqual([]);
    expect(check(`import { Page } from "parachute";\nconst help = \`import { Modal } from "parachute"\`;\nexport default () => <Page title={help} />;`).errors).toEqual([]);
    expect(check(`import { Page, Modal } from "parachute";\nexport default () => <Page title="x" />;`).errors).toEqual([]);
    // code that doesn't compile is read from its source, strings emptied
    expect(said(check(`import { Page, Modal } from "parachute";\nconst s = "Spinner";\nexport default () => <Modal>;`))).not.toMatch(/"Spinner"/);
  });
});

describe("what runs, but not right, is a warning", () => {
  test("a top-level declaration shadowing an import", () => {
    const r = check(`import { Page } from "parachute";\nfunction Page() { return null; }\nexport default () => <Page />;`);
    expect(r.errors).toEqual([]);
    expect(r.warnings.join(" | ")).toMatch(/declares "Page" at the top, the name of an import/);
  });

  test("CSS an older phone's WebView drops, in a <style> text or a style value, not in a comment", () => {
    const css = check(`const CSS = \`.row:has(.x) { color: color-mix(in srgb, red, blue); }\`;\nexport default () => <div style={{ color: "light-dark(#000, #fff)" }}><style>{CSS}</style></div>;`);
    expect(css.errors).toEqual([]);
    expect(css.warnings).toHaveLength(3);
    expect(css.warnings.join(" | ")).toMatch(/`:has\(`.*Daylight DC-1/);
    expect(css.warnings.join(" | ")).toMatch(/`color-mix\(`/);
    expect(css.warnings.join(" | ")).toMatch(/`light-dark\(`/);
    expect(check(`// no :has( here, nor color-mix(\nexport default () => null;`).warnings).toEqual([]);
  });

  test("code past the size an applet from someone else's vault may have", () => {
    const big = `export default () => null;\n// ${"x".repeat(MAX_CODE_CHARS)}`;
    const r = check(big);
    expect(r.errors).toEqual([]);
    expect(r.warnings.join(" | ")).toMatch(/characters, past the 200,000 an applet opened from someone else's vault may have/);
  });
});

describe("an HTML applet", () => {
  test("isn't compiled; its CSS and size are checked", () => {
    expect(check(`<!doctype html><p>import x from "lodash"; <b>{</b></p>`, "html")).toEqual({ errors: [], warnings: [], imports: [], bytes: 54 });
    const r = check(`<style>.a:has(.b){}</style><!-- color-mix( in a comment -->`, "html");
    expect(r.warnings).toHaveLength(1);
    expect(r.warnings[0]).toMatch(/^the page uses `:has\(`/);
  });

  test("an empty body or another extension is an error", () => {
    expect(said(check("  \n", "html"))).toMatch(/the body is empty/);
    expect(said(check(GOOD, "md"))).toMatch(/the extension is "md"/);
  });
});

describe("its own files, when the records beside it are known", () => {
  const MAIN = `import { Shelf } from "./shelf";\nimport "./styles.css";\nexport default () => <Shelf />;`;
  test("each is there, of its kind, compiles and imports only what the frame gives", () => {
    const ok = check(MAIN, "tsx", [
      { name: "shelf", extension: "tsx", body: `import { List } from "parachute";\nexport function Shelf() { return <List rows={[]} />; }` },
      { name: "styles", extension: "css", body: `.a { color: var(--text); }` },
    ]);
    expect(ok.errors).toEqual([]);
    expect(ok.warnings).toEqual([]);

    const bad = check(MAIN, "tsx", [
      { name: "shelf", extension: "tsx", body: `import { Modal } from "parachute";\nimport dayjs from "dayjs";\nimport C from "component:x";\nexport function Shelf() { return <Modal at={dayjs()}><C /></Modal>; }` },
      { name: "styles", extension: "md", body: `.a {}` },
    ]);
    expect(bad.errors.join(" | ")).toMatch(/file "shelf" imports "dayjs"/);
    expect(bad.errors.join(" | ")).toMatch(/file "shelf" imports a component \("component:x"\): only the applet's main record may/);
    expect(bad.errors.join(" | ")).toMatch(/file "shelf" takes "Modal"/);
    expect(bad.errors.join(" | ")).toMatch(/file "styles" is "md": "\.\/styles\.css" needs css/);

    const missing = check(MAIN, "tsx", [{ name: "styles", extension: "css", body: `.a:has(.b) {}` }]);
    expect(missing.errors).toEqual([`it imports "./shelf", and there is no record "shelf" in its folder`]);
    expect(missing.warnings.join(" | ")).toMatch(/file "styles" uses `:has\(`/);
    // `//` is no comment in CSS: a url before the hazard on the same line hides nothing
    const url = check(MAIN, "tsx", [{ name: "styles", extension: "css", body: `a { background: url(http://x/y.png) } li:has(b) { color: red } /* .c:has(d) */` }]);
    expect(url.warnings.join(" | ")).toMatch(/file "styles" uses `:has\(`/);
    const quoted = check(MAIN, "tsx", [{ name: "styles", extension: "css", body: `a::before { content: "/*" } li:has(b) { color: red } /* end */` }]);
    expect(quoted.warnings.join(" | ")).toMatch(/file "styles" uses `:has\(`/);
  });

  test("a dry run that doesn't know them doesn't look for them", () => {
    expect(check(MAIN).errors).toEqual([]);
  });
});

describe("the app's own applets", () => {
  // Copied from ParachuteComputer/parachute (fixtures/app-applets/README.md); PARACHUTE_APP_APPLETS checks a whole
  // checkout's applets/ folder instead.
  const dirs = [join(import.meta.dir, "__fixtures__", "app-applets"), ...(process.env.PARACHUTE_APP_APPLETS ? [process.env.PARACHUTE_APP_APPLETS] : [])];
  // a fixture's name has `.txt` added (`starter.tsx.txt`), so no TypeScript build compiles it
  const applets = dirs.flatMap((dir) => readdirSync(dir).filter((f) => /\.(tsx|jsx|html)(\.txt)?$/.test(f)).map((f) => ({ dir, f })));
  const kindOf = (f: string) => f.replace(/\.txt$/, "").split(".").pop()!;

  test("every one checks with no errors (no false positives)", () => {
    expect(applets.length).toBeGreaterThanOrEqual(13);
    for (const { dir, f } of applets) {
      const name = f.replace(/\.txt$/, "").replace(/\.\w+$/, "");
      const own = join(dir, name);
      const files = existsSync(own)
        ? readdirSync(own).map((x) => ({ name: x.replace(/\.txt$/, "").replace(/\.\w+$/, ""), extension: kindOf(x), body: readFileSync(join(own, x), "utf8") }))
        : undefined;
      const r = checkAppletCode({ body: readFileSync(join(dir, f), "utf8"), extension: kindOf(f), ...(files ? { files } : {}) });
      expect(r.errors, `${dir}/${f}`).toEqual([]);
      expect(r.imports, f).toContain("parachute");
    }
  });

  test("the applet recipe's examples check with no errors or warnings", () => {
    for (const body of [APPLET_EXAMPLE_CODE, PROJECTS_EXAMPLE_CODE, RUNS_EXAMPLE_CODE]) expect(checkAppletCode({ body, extension: "tsx" })).toMatchObject({ errors: [], warnings: [] });
    const r = checkAppletRecord({ tags: APPLET_EXAMPLE.types, extension: APPLET_EXAMPLE.extension, metadata: APPLET_EXAMPLE.fields, content: APPLET_EXAMPLE_CODE });
    expect(r.errors).toEqual([]);
  });

  test("the starter, with its manifest, is ok as a record", () => {
    const dir = join(import.meta.dir, "__fixtures__", "app-applets");
    const meta = JSON.parse(readFileSync(join(dir, "starter.json"), "utf8"));
    const r = checkAppletRecord({ tags: meta.types, extension: meta.extension, metadata: meta.fields, content: readFileSync(join(dir, "starter.tsx.txt"), "utf8") });
    expect(r.errors).toEqual([]);
    expect(r.ok).toBe(true);
  });

  test("every name the applets take from \"parachute\" is a known one", () => {
    for (const { dir, f } of applets) {
      const src = readFileSync(join(dir, f), "utf8");
      for (const m of src.matchAll(/import\s*\{([^}]*)\}\s*from\s*"parachute"/g)) {
        for (const raw of m[1]!.split(",")) {
          const n = raw.trim().replace(/^type\s+/, "").split(/\s+as\s+/)[0]!;
          if (n && n !== "...") expect(PARACHUTE_EXPORTS.has(n), `${f}: ${n}`).toBe(true);
        }
      }
    }
  });

  test("every part heading in APPLET_PARTS is synced into APPLET_PART_NAMES and passes checkAppletCode with zero false positives", () => {
    const nonPartSections = new Set(["Find a part", "Layout", "Plain HTML", "Adding a part"]);
    const headings: string[] = [];
    for (const sec of APPLET_PARTS.split(/^## /m).slice(1)) {
      const title = sec.split("\n", 1)[0]!.trim();
      if (nonPartSections.has(title)) continue;
      for (const m of sec.matchAll(/^### ([^\s#]+)/gm)) headings.push(m[1]!);
    }
    const sortedHeadings = [...new Set(headings)].sort();
    expect(sortedHeadings.length).toBeGreaterThanOrEqual(43);
    expect([...APPLET_PART_NAMES].sort()).toEqual(sortedHeadings);
    for (const part of ["Attachments", "Attachment", "Gallery", "Player", "Attach", "useAttachments", "useSettings", "useQueued", "settings"]) {
      expect(sortedHeadings, part).toContain(part);
    }
    // removed parts stay gone from both docs and checker
    expect(sortedHeadings).not.toContain("MailBody");
    expect(PARACHUTE_EXPORTS.has("MailBody")).toBe(false);
    expect(said(check(`import { MailBody } from "parachute";\nexport default () => <MailBody />;`))).toMatch(/"MailBody"/);

    for (const part of sortedHeadings) {
      expect(PARACHUTE_EXPORTS.has(part), `PARACHUTE_EXPORTS should include ${part}`).toBe(true);
      const r = check(`import { ${part} } from "parachute";\nexport default () => (${part} ? null : null);`);
      expect(r.errors, `checkAppletCode should accept synced part ${part}`).toEqual([]);
      expect(r.warnings, `checkAppletCode should not warn on synced part ${part}`).toEqual([]);
    }
  });
});
