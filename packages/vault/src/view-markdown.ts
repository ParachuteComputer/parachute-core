/**
 * The Markdown the public `/view` page renders. A published note is untrusted text on a world-readable page, so
 * nothing in it passes through as HTML: every tag here is written by this file, everything else is escaped.
 */
import { parseWikilinks } from "../core/src/wikilinks.ts";

/** Where a `[[target]]` leads for this reader, or null when there is nothing they can open (it is then only its label). */
export type WikilinkHref = (target: string) => string | null;

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function renderMarkdown(md: string, wikilinkHref: WikilinkHref): string {
  const inline = (text: string) => renderInline(text, wikilinkHref);
  const lines = md.split("\n");
  const out: string[] = [];
  let inCodeBlock = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;

    if (line.trimStart().startsWith("```")) {
      out.push(inCodeBlock ? "</code></pre>" : "<pre><code>");
      inCodeBlock = !inCodeBlock;
      continue;
    }
    if (inCodeBlock) {
      out.push(escapeHtml(line));
      continue;
    }

    const trimmed = line.trim();

    if (!trimmed) {
      out.push("");
      continue;
    }

    const headerMatch = trimmed.match(HEADING);
    if (headerMatch) {
      const level = headerMatch[1]!.length;
      out.push(`<h${level}>${inline(headerMatch[2]!)}</h${level}>`);
      continue;
    }

    if (isListItem(trimmed)) {
      out.push("<ul>", listItem(trimmed.slice(2), inline));
      while (i + 1 < lines.length && isListItem(lines[i + 1]!.trim())) {
        out.push(listItem(lines[++i]!.trim().slice(2), inline));
      }
      out.push("</ul>");
      continue;
    }

    const aligns = trimmed.includes("|") ? tableAligns(trimmed, lines[i + 1]) : null;
    if (aligns) {
      out.push('<div class="table"><table>', `<thead>${tableRow(trimmed, aligns, "th", inline)}</thead>`, "<tbody>");
      i++;
      while (i + 1 < lines.length && isTableRow(lines[i + 1]!.trim())) {
        out.push(tableRow(lines[++i]!.trim(), aligns, "td", inline));
      }
      out.push("</tbody>", "</table></div>");
      continue;
    }

    const callout = trimmed.match(CALLOUT);
    if (callout) {
      const emoji = callout[1] ? `<span class="emoji">${escapeHtmlText(callout[1])}</span>` : "";
      out.push(`<aside class="callout">${emoji}<div>${calloutBody(callout[2]!)}</div></aside>`);
      continue;
    }

    out.push(`<p>${inline(trimmed)}</p>`);
  }

  if (inCodeBlock) out.push("</code></pre>");
  return out.join("\n");
}

const HEADING = /^(#{1,6})\s+(.+)/;
const isListItem = (trimmed: string) => trimmed.startsWith("- ") || trimmed.startsWith("* ");

function listItem(item: string, inline: (text: string) => string): string {
  const task = item.match(/^\[([ xX])\]\s+(.+)/s);
  if (!task) return `<li>${inline(item)}</li>`;
  const checked = task[1] === " " ? "" : " checked";
  return `<li class="task"><label><input type="checkbox" disabled${checked}> ${inline(task[2]!)}</label></li>`;
}

// ---------------------------------------------------------------------------
// Tables
// ---------------------------------------------------------------------------

/** A row's cells: split at `|`, but not at `\|` nor inside `[[target|label]]`. */
function tableCells(row: string): string[] {
  const cells = [""];
  const parts = row.replace(/^\|/, "").match(/\\\||\[\[[^\[\]]*\]\]|\||[^|\\\[]+|[\\\[]/g) ?? [];
  for (const part of parts) {
    if (part === "|") cells.push("");
    else cells[cells.length - 1] += part.replace(/\\\|/g, "|");
  }
  if (parts.at(-1) === "|") cells.pop();
  return cells.map((c) => c.trim());
}

/** Each column's alignment style when `next` is the separator line of a table headed by `header`, else null. */
function tableAligns(header: string, next: string | undefined): string[] | null {
  if (!next?.includes("|")) return null; // a bare `---` is a rule
  const marks = tableCells(next.trim());
  if (!marks.every((m) => /^:?-+:?$/.test(m)) || marks.length !== tableCells(header).length) return null;
  return marks.map((m) => (!m.endsWith(":") ? "" : ` style="text-align:${m.startsWith(":") ? "center" : "right"}"`));
}

const isTableRow = (trimmed: string) =>
  trimmed.includes("|") && !isListItem(trimmed) && !HEADING.test(trimmed) && !trimmed.startsWith("```");

/** One row. Cells past the header's are dropped, as in GFM; missing ones are one spanning cell, so a wide header can't multiply. */
function tableRow(row: string, aligns: string[], tag: "th" | "td", inline: (text: string) => string): string {
  const cells = tableCells(row).slice(0, aligns.length);
  const missing = aligns.length - cells.length;
  const rest = missing > 0 ? `<td${missing > 1 ? ` colspan="${missing}"` : ""}></td>` : "";
  return `<tr>${cells.map((c, n) => `<${tag}${aligns[n]}>${inline(c)}</${tag}>`).join("")}${rest}</tr>`;
}

// ---------------------------------------------------------------------------
// Callouts
// ---------------------------------------------------------------------------

/** The one HTML block that is read: a callout as Prism saves it, on its own line, with these two attributes only. */
const CALLOUT = /^<div data-emoji="([^"<>]*)" data-type="callout">(.*)<\/div>$/;

/** Text out of saved HTML: escaped again, keeping the entities a serializer writes for plain characters. */
const escapeHtmlText = (s: string) => escapeHtml(s).replace(/&amp;(amp|lt|gt|quot|nbsp|#39);/g, "&$1;");

/**
 * A callout's inside: bare `<p> <strong> <em> <code> <br>`, each open once at a time and closed in order. Any other
 * tag, or one of these with an attribute, is text; what is left open is closed here, so nothing reaches outside.
 */
function calloutBody(html: string): string {
  const open: string[] = [];
  let out = "";
  for (const part of html.split(/(<\/?(?:p|strong|em|code)>|<br ?\/?>)/)) {
    const tag = part.match(/^<(\/?)(p|strong|em|code|br) ?\/?>$/);
    if (!tag) out += escapeHtmlText(part);
    else if (tag[2] === "br") out += "<br>";
    else if (tag[1] && open.at(-1) === tag[2]) out += `</${open.pop()}>`;
    else if (!tag[1] && !open.includes(tag[2]!) && (tag[2] !== "p" || open.length === 0)) {
      open.push(tag[2]!);
      out += part;
    } else out += escapeHtml(part);
  }
  return out + open.reverse().map((t) => `</${t}>`).join("");
}

// ---------------------------------------------------------------------------
// Inline
// ---------------------------------------------------------------------------

const CODE = /(?<!`)(`{1,32})(?!`)(.+?)(?<!`)\1(?!`)/g;
const WIKILINK = /!?\[\[[^\[\]]+\]\]/g;
/** `[label](address)`: one level of brackets in a label and of parentheses in an address, and no link in a label. */
const LINK = /\[((?:[^\[\]﷑]|\[[^\[\]﷑]*\](?!\())+)\]\(((?:[^()]|\([^()]*\))+)\)/g;
const EMPHASIS = /\*\*(?!\*\*)(?<strong>.+?)\*\*(?!\*)|\*(?<em>(?:\*\*[^*]+\*\*|[^*])+?)\*(?!\*)/g;

/** Unicode noncharacters, which text never holds: each brackets the number of a finished span (code; a link). */
const HELD = /([﷐﷑])(\d+)\1/g;

/**
 * Tightest mark first: code, then `[[wikilinks]]`, then links, then emphasis. Each finished span is held out of the
 * text behind its number, so no later mark can start or close inside it.
 */
function renderInline(text: string, wikilinkHref: WikilinkHref): string {
  const held: { raw: string; html: string }[] = [];
  const hold = (mark: string, raw: string, html: string) => `${mark}${held.push({ raw, html }) - 1}${mark}`;
  const raw = (s: string): string => s.replace(HELD, (_m, _mark, n) => raw(held[n]!.raw));
  const html = (s: string): string => s.replace(HELD, (_m, _mark, n) => held[n]!.html);

  return html(emphasis(
    text
      .replace(/[﷐﷑]/g, "�")
      .replace(CODE, (m, _ticks, code) => hold("﷐", m, `<code>${escapeHtml(code)}</code>`))
      .replace(WIKILINK, (m) => hold("﷑", m, wikilink(raw(m), wikilinkHref)))
      .replace(LINK, (m, label, url) => hold("﷑", m, anchor(safeAddress(raw(url)), html(emphasis(label))))),
  ));
}

function emphasis(text: string): string {
  let out = "";
  let last = 0;
  for (const m of text.matchAll(EMPHASIS)) {
    const { strong, em } = m.groups!;
    out += escapeHtml(text.slice(last, m.index));
    out += strong !== undefined ? `<strong>${emphasis(strong)}</strong>` : `<em>${emphasis(em!)}</em>`;
    last = m.index + m[0].length;
  }
  return out + escapeHtml(text.slice(last));
}

const anchor = (href: string | null, inner: string) => (href === null ? inner : `<a href="${escapeHtml(href)}">${inner}</a>`);

function wikilink(raw: string, wikilinkHref: WikilinkHref): string {
  const link = parseWikilinks(raw)[0];
  if (!link) return escapeHtml(raw); // `[[#Heading]]`: names no record
  return anchor(wikilinkHref(link.target), escapeHtml(link.display || raw.replace(/^!?\[\[|(\|.*)?\]\]$/g, "").trim()));
}

/** A link's address when it is http, https, mailto or relative, else null. Its `"title"` is dropped. */
function safeAddress(url: string): string | null {
  const address = url.trim().replace(/(?<!\s)\s+"[^"]*"$/, "");
  // Any colon before the first `/`, `?` or `#` counts as a scheme, so one spelled oddly (`java\tscript:`) is refused too.
  return /^(https?|mailto):/i.test(address) || !/^[^/?#]*:/.test(address) ? address : null;
}
