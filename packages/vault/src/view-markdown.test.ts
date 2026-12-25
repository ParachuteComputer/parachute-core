/**
 * What `/vault/<name>/view/<id>` makes of a note's Markdown, asked at the route against a real vault. A published
 * note is world-readable HTML written by whoever wrote the note, so most of this is about what must stay text.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";

const home = mkdtempSync(join(tmpdir(), "vault-view-markdown-"));
const prevHome = process.env.PARACHUTE_HOME;
process.env.PARACHUTE_HOME = home;

const { route } = await import("./routing.ts");
const { handleViewNote } = await import("./routes.ts");
const { renderMarkdown } = await import("./view-markdown.ts");
const { writeVaultConfig } = await import("./config.ts");
const { clearVaultStoreCache, getVaultStore } = await import("./vault-store.ts");

const V = "viewmd";
let tools: string;
let hidden: string;

/** The page's body, as an anonymous reader gets it for a published note holding `content`. */
async function body(content: string): Promise<string> {
  const note = await getVaultStore(V).createNote(content, { tags: ["publish"] });
  const req = new Request(`http://localhost:1940/vault/${V}/view/${note.id}`);
  const res = await route(req, new URL(req.url).pathname);
  expect(res.status).toBe(200);
  return bodyOf(await res.text());
}

const bodyOf = (html: string) => html.slice(html.indexOf("<body>") + 6, html.indexOf("</body>")).trim();

/** Every tag the page really has, as a browser's tokenizer would see it (attribute values can't hide a `>`: they are escaped). */
const tagsIn = (html: string) => [...html.matchAll(/<\/?([a-z][a-z0-9]*)/gi)].map((m) => m[1]!.toLowerCase());

beforeAll(async () => {
  clearVaultStoreCache();
  writeVaultConfig({ name: V, api_keys: [], created_at: new Date().toISOString() });
  const store = getVaultStore(V);
  tools = (await store.createNote("A spade.", { path: "Garden/Tools", tags: ["publish"] })).id;
  hidden = (await store.createNote("Not published.", { path: "Garden/Hidden" })).id;
});

afterAll(() => {
  clearVaultStoreCache();
  if (prevHome === undefined) delete process.env.PARACHUTE_HOME;
  else process.env.PARACHUTE_HOME = prevHome;
  rmSync(home, { recursive: true, force: true });
});

describe("links on /view", () => {
  const SEEDS = '<a href="https://example.org/seeds">the seed list</a>';
  const toolsLink = (label: string) => `<a href="/vault/${V}/view/${tools}">${label}</a>`;

  test("a wikilink doesn't swallow the Markdown link after it", async () => {
    expect(await body("See [[Garden/Tools]] and [the seed list](https://example.org/seeds)."))
      .toBe(`<p>See ${toolsLink("Garden/Tools")} and ${SEEDS}.</p>`);
  });

  test("a Markdown link, then a wikilink", async () => {
    expect(await body("[the seed list](https://example.org/seeds), then [[Garden/Tools]]"))
      .toBe(`<p>${SEEDS}, then ${toolsLink("Garden/Tools")}</p>`);
  });

  test("two wikilinks on one line, one by its last part, one with a label", async () => {
    expect(await body("[[Tools]] and [[Garden/Tools#Spades|the *good* tools]]"))
      .toBe(`<p>${toolsLink("Tools")} and ${toolsLink("the *good* tools")}</p>`);
  });

  test("a wikilink the reader can't open reads the same whether its record is hidden or missing", async () => {
    expect(await body("[[Garden/Hidden|a]] and [[Garden/Nowhere|b]]")).toBe("<p>a and b</p>");
  });

  test("a reader who may see the hidden record gets the link", async () => {
    const store = getVaultStore(V);
    const note = await store.createNote("[[Garden/Hidden]]", { tags: ["diary"] });
    const open = await handleViewNote(store, note.id, { authenticated: true });
    expect(bodyOf(await open.text())).toBe(`<p><a href="/vault/${V}/view/${hidden}">Garden/Hidden</a></p>`);
    const narrow = await handleViewNote(store, note.id, { authenticated: true, visible: (n) => n.id !== hidden });
    expect(bodyOf(await narrow.text())).toBe("<p>Garden/Hidden</p>");
  });

  test("brackets and markers in code stay as written", async () => {
    expect(await body("`[[x]]` and `[a](https://example.org)` and `a ** b` and `c ** d`"))
      .toBe("<p><code>[[x]]</code> and <code>[a](https://example.org)</code> and <code>a ** b</code> and <code>c ** d</code></p>");
  });

  test("emphasis and links can't close on a mark inside code or an address", async () => {
    expect(await body("**Use `** [x](/y)` here**")).toBe("<p><strong>Use <code>** [x](/y)</code> here</strong></p>");
    expect(await body("*a `*` b* and **[c](/d**e) f**"))
      .toBe('<p><em>a <code>*</code> b</em> and <strong><a href="/d**e">c</a> f</strong></p>');
    expect(await body("[a `](/x)` b](/y)")).toBe('<p><a href="/y">a <code>](/x)</code> b</a></p>');
    expect(await body("**a [[Garden/Tools|b ** c]] d**")).toBe(`<p><strong>a ${toolsLink("b ** c")} d</strong></p>`);
  });

  test("an address keeps its backticks and brackets, and a link never holds a link", async () => {
    expect(await body("[a](/`b`/[[c]])")).toBe('<p><a href="/`b`/[[c]]">a</a></p>');
    expect(await body("[see [[Garden/Tools]] b](/y)")).toBe(`<p>[see ${toolsLink("Garden/Tools")} b](/y)</p>`);
  });

  test("text that looks like the renderer's own placeholders is only text", async () => {
    expect(await body("\uFDD00\uFDD0 \uFDD10\uFDD1 \uFDD09\uFDD0 `x`")).toBe("<p>\uFFFD0\uFFFD \uFFFD0\uFFFD \uFFFD9\uFFFD <code>x</code></p>");
  });

  test("HTML in code is escaped", async () => {
    expect(await body("`<script>alert(1)</script>`")).toBe("<p><code>&lt;script&gt;alert(1)&lt;/script&gt;</code></p>");
  });

  test("a label may hold brackets, but not another link", async () => {
    expect(await body("[`a[0]`](/x) [[Draft] Title](/y)")).toBe('<p><a href="/x"><code>a[0]</code></a> <a href="/y">[Draft] Title</a></p>');
    expect(await body("[see [a](/x) b](/y)")).toBe('<p>[see <a href="/x">a</a> b](/y)</p>');
  });

  test("an unclosed or stray bracket leaves the links after it alone", async () => {
    expect(await body("[[Garden/Tools and [the seed list](https://example.org/seeds)"))
      .toBe(`<p>[[Garden/Tools and ${SEEDS}</p>`);
    expect(await body("[note: see [the seed list](https://example.org/seeds)")).toBe(`<p>[note: see ${SEEDS}</p>`);
    expect(await body("[[[Garden/Tools]]] [[]] [[#Heading]]")).toBe(`<p>[${toolsLink("Garden/Tools")}] [[]] [[#Heading]]</p>`);
  });

  test("emphasis holds links, and links hold emphasis", async () => {
    expect(await body("**[[Garden/Tools]]** *a **b** c* ***d*** [**e**](/f_(g))"))
      .toBe(`<p><strong>${toolsLink("Garden/Tools")}</strong> <em>a <strong>b</strong> c</em> <strong><em>d</em></strong> <a href="/f_(g)"><strong>e</strong></a></p>`);
  });

  test("web, mail and relative addresses link", async () => {
    for (const url of ["http://a.example/?b=1&c=2", "HTTPS://a.example", "mailto:a@b.example", "/x", "#y", "../z", "Some/Note.md", "?q=a:b"]) {
      expect(await body(`[t](${url})`)).toBe(`<p><a href="${url.replace("&", "&amp;")}">t</a></p>`);
    }
  });

  test("an address with any other scheme, however it is spelled, is only its label", async () => {
    for (const url of [
      "javascript:alert(1)", "JavaScript:alert(1)", " javascript:alert(1)", "java\tscript:alert(1)", "\u0001javascript:alert(1)",
      "data:text/html;base64,PHNjcmlwdD4=", "vbscript:x", "file:///etc/passwd", "blob:x",
    ]) {
      expect(await body(`[t](${url})`)).toBe("<p>t</p>");
    }
    // An entity isn't decoded, so this one is a relative address with a fragment, not a script.
    expect(await body("[t](javascript&#58;alert)")).toBe('<p><a href="javascript&amp;#58;alert">t</a></p>');
  });

  test("an address can't break out of its attribute", async () => {
    const html = await body('[t](https://a.example/"onmouseover="alert(1)) [u](https://a.example/"><script>alert(1)</script>)');
    expect(new Set(tagsIn(html))).toEqual(new Set(["p", "a"]));
    expect(html).not.toMatch(/"\s*onmouseover=/);
  });
});

describe("tables on /view", () => {
  test("header, separator and rows make a table, escaped, with links in cells", async () => {
    const html = await body([
      "| Bed | Crop | Sown |", "|:--|:-:|--:|", "| 1 | [[Garden/Tools|Peas]] | <b>March</b> |", "| 2 | a \\| b `c` |", "", "After",
    ].join("\n"));
    expect(html.replace(/\n/g, "")).toBe(
      '<div class="table"><table><thead><tr><th>Bed</th><th style="text-align:center">Crop</th><th style="text-align:right">Sown</th></tr></thead>' +
      `<tbody><tr><td>1</td><td style="text-align:center"><a href="/vault/${V}/view/${tools}">Peas</a></td><td style="text-align:right">&lt;b&gt;March&lt;/b&gt;</td></tr>` +
      '<tr><td>2</td><td style="text-align:center">a | b <code>c</code></td><td></td></tr></tbody></table></div><p>After</p>',
    );
  });

  test("a wikilink whose pipe is escaped for the table links, by path or last part, only to what the reader may open", async () => {
    const store = getVaultStore(V);
    for (const path of ["One/Twice", "Two/Twice", "Far/Garden/Tools"]) await store.createNote("x", { path, tags: ["publish"] });
    const once = (await store.createNote("x", { path: "One/Once", tags: ["publish"] })).id;
    await store.createNote("x", { path: "Unseen/Once" });
    const far = (await store.getNoteByPath("Far/Garden/Tools"))!.id;
    const cells = ["Garden/Tools", "far/garden/tools", "Garden/Hidden", "Twice", "Garden/Nowhere", "Once "].map((t) => `| [[${t}\\|Spade]] |`);
    const html = await body(["| a |", "|---|", ...cells].join("\n"));
    const link = `<a href="/vault/${V}/view/${tools}">Spade</a>`;
    expect([...html.matchAll(/<td>(.*?)<\/td>/g)].map((m) => m[1])).toEqual([link, link.replace(tools, far), "Spade", "Spade", "Spade", link.replace(tools, once)]);
  });

  test("the same for a record last saved when the backslash was read as the target's", async () => {
    const store = getVaultStore(V);
    const note = await store.createNote("| a |\n|---|\n| [[Garden/Tools\\|Spade]] |", { tags: ["publish"] });
    store.db.prepare("UPDATE links SET written = 'Garden/Tools\\', text_key = 'garden/tools\\', state = 'missing', target_id = NULL, bound_at = NULL WHERE source_id = ?").run(note.id);
    const req = new Request(`http://localhost:1940/vault/${V}/view/${note.id}`);
    expect(await (await route(req, new URL(req.url).pathname)).text()).toContain(`<td><a href="/vault/${V}/view/${tools}">Spade</a></td>`);
  });

  test("lines with pipes but no separator of the same width stay text", async () => {
    expect(await body("a | b\nc | d")).toBe("<p>a | b</p>\n<p>c | d</p>");
    expect(tagsIn(await body("a | b\n---|---|---"))).not.toContain("table");
    expect(tagsIn(await body("```\n| a |\n|---|\n```"))).not.toContain("table");
  });

  test("a line with a labelled wikilink above a rule isn't a table", async () => {
    expect(await body("See [[Garden/Tools|tools]]\n---\nnext | thing"))
      .toBe(`<p>See <a href="/vault/${V}/view/${tools}">tools</a></p>\n<p>---</p>\n<p>next | thing</p>`);
  });

  test("a heading, list or code block right after a table ends it", async () => {
    for (const [next, tag] of [["# h | i", "h1"], ["- h | i", "ul"], ["```a|b", "pre"]] as const) {
      expect(await body(`| a |\n|---|\n| b |\n${next}`)).toContain(`</table></div>\n<${tag}>`);
    }
  });

  test("a wide header over many short rows doesn't multiply into a huge page", async () => {
    const wide = 2000;
    const md = `${"|a".repeat(wide)}|\n${"|-".repeat(wide)}|\n${"|x|\n".repeat(wide)}`;
    expect((await body(md)).length).toBeLessThan(md.length * 12);
  });
});

test("task items are read-only checkboxes; other items are as before", async () => {
  expect((await body("- [x] Buy **twine**\n- [ ] Dig\n* [X] Done\n- plain\n- [x](https://a.example)\n- [y] no\n- [x] a\rb")).replace(/\n/g, "")).toBe(
    '<ul><li class="task"><label><input type="checkbox" disabled checked> Buy <strong>twine</strong></label></li>' +
    '<li class="task"><label><input type="checkbox" disabled> Dig</label></li>' +
    '<li class="task"><label><input type="checkbox" disabled checked> Done</label></li>' +
    '<li>plain</li><li><a href="https://a.example">x</a></li><li>[y] no</li>' +
    '<li class="task"><label><input type="checkbox" disabled checked> a\rb</label></li></ul>',
  );
});

describe("callouts on /view", () => {
  const callout = (inner: string, emoji = "💡") => `<div data-emoji="${emoji}" data-type="callout">${inner}</div>`;
  const shown = (inner: string, emoji = "💡") => `<aside class="callout"><span class="emoji">${emoji}</span><div>${inner}</div></aside>`;

  test("the callout shape is rendered with its inline formatting", async () => {
    expect(await body(callout("<p>Water <strong>early</strong>.</p>"))).toBe(shown("<p>Water <strong>early</strong>.</p>"));
    expect(await body(callout("<p><em>a</em><br><code>b &lt; c &amp; d</code></p><p>e</p>")))
      .toBe(shown("<p><em>a</em><br><code>b &lt; c &amp; d</code></p><p>e</p>"));
  });

  test("anything else inside one is text", async () => {
    for (const [inner, want] of [
      ["<p><script>alert(1)</script></p>", "<p>&lt;script&gt;alert(1)&lt;/script&gt;</p>"],
      ["<img src=x onerror=alert(1)>", "&lt;img src=x onerror=alert(1)&gt;"],
      ['<p onclick="x()">a</p>', "&lt;p onclick=&quot;x()&quot;&gt;a&lt;/p&gt;"],
      ['<a href="javascript:alert(1)">a</a>', "&lt;a href=&quot;javascript:alert(1)&quot;&gt;a&lt;/a&gt;"],
      ["[a](javascript:alert(1))", "[a](javascript:alert(1))"],
      ["<strong/onclick=x>a", "&lt;strong/onclick=x&gt;a"],
      ["&lt;script&gt;&#60;b&#62;", "&lt;script&gt;&amp;#60;b&amp;#62;"],
    ] as const) {
      expect(await body(callout(inner))).toBe(shown(want));
    }
  });

  test("unclosed and crossed tags can't reach outside it", async () => {
    expect(await body(callout("<p><strong>a"))).toBe(shown("<p><strong>a</strong></p>"));
    expect(await body(callout("<strong><em>a</strong></em></aside></div>b")))
      .toBe(shown("<strong><em>a&lt;/strong&gt;</em>&lt;/aside&gt;&lt;/div&gt;b</strong>"));
  });

  test("a quote can't break out of data-emoji: the line isn't a callout, so it is text", async () => {
    for (const line of [
      callout("<p>a</p>", '" onmouseover="alert(1)'),
      callout("<p>a</p>", '"><img src=x onerror=alert(1)>'),
      '<div data-emoji="x" data-type="callout" onclick="x()"><p>a</p></div>',
      '<div data-emoji="x" data-type="callout"><p>a</p>',
      '<div class="x"><p>a</p></div>',
      "<img src=x onerror=alert(1)>",
    ]) {
      expect(tagsIn(await body(line))).toEqual(["p", "p"]);
    }
    expect(await body(callout("a", "&quot;&lt;b&gt;'"))).toBe(shown("a", "&quot;&lt;b&gt;'"));
  });

  test("in a code block it is code", async () => {
    expect(tagsIn(await body("```\n" + callout("<p>a</p>") + "\n```"))).toEqual(["pre", "code", "code", "pre"]);
  });
});

test("a long line of openers renders without running away", () => {
  const start = performance.now();
  for (const s of ["[", "[[", "[a](", "*", "**a", "*a**b**", "*a**b**c", "`", "` ``", "|", "<p>"]) {
    const line = s.repeat(200_000 / s.length);
    renderMarkdown(`${line}\n<div data-emoji="x" data-type="callout">${line}</div>`, () => null);
  }
  renderMarkdown(`[a](x${" ".repeat(400_000)}y)`, () => null);
  renderMarkdown(Array.from({ length: 1400 }, (_, n) => "`".repeat(n + 1)).join(" "), () => null);
  expect(performance.now() - start).toBeLessThan(4_000);
});
