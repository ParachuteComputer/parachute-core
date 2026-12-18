/**
 * How to build a screen over a vault's records (T-476; Aaron, 11-28: "we do want the right skill for how we build
 * these things wherever they live"): where it should live, and the two recipes, a live page in the chat (an artifact)
 * and an applet in the Parachute app. One text, served three ways, because clients differ in what they can read:
 *
 *   - the `pages-and-applets` skill (skill-files.ts), for a client with the MCP Skills extension;
 *   - the `docs` tool's built-in copies (docs-tool.ts OFFLINE_PAGES), for every client, until the site has the page;
 *   - one section of the connect-time brief (vault-projection.ts LIVE_PAGE_BLOCK), which names the docs topics.
 *
 * Pure text: this file imports nothing, so docs-tool.ts (which a Worker takes without the engine) can import it.
 *
 * The live-page recipe: how a page refreshes and how a refusal reaches it were measured in the real claude.ai on
 * 2026-11-27 (pull request #172); the Refresh-first default is Aaron's, 11-28 (#179); which errors clear the rows is
 * read from the artifact runtime's contract. The applet recipe is the short form of the Parachute app's own guide
 * (ParachuteComputer/parachute docs/WRITE-AN-APPLET.md); its example is checked with the app's checker and run in the
 * app (the pull request says how).
 */

/** The docs topics the recipe texts are served under (docs-tool.ts), and the site's pages of the same names. */
export const BUILD_TOPICS = {
  choose: "build/page-or-applet",
  livePage: "use/claude-artifacts",
  applet: "build/make-an-applet",
  parts: "build/components",
  examples: "build/applet-examples",
  look: "build/change-the-look",
  website: "build/a-website",
} as const;

/** Where the screen recipes are, in the words of the channel this copy is served on. */
export interface RecipeLinks {
  livePage: string;
  applet: string;
  website?: string;
  look?: string;
}

/** Where the applet recipe's two companions are, in the words of the channel this copy is served on. */
export interface AppletLinks {
  /** the parts catalogue: every part, when to use it, its props, an example */
  parts: string;
  /** the three worked examples */
  examples: string;
}

/** Where it should live. `links` names the recipes as this channel reaches them. */
export function pageOrApplet(links: RecipeLinks): string {
  const websiteLink = links.website ?? `\`docs {topic: "${BUILD_TOPICS.website}"}\``;
  const lookLink = links.look ?? `\`docs {topic: "${BUILD_TOPICS.look}"}\``;
  return `There are three ways to give someone a screen over their records. All three read and write the same records, so
choosing one never locks them in.

| | A live page | An applet | A standalone website |
|---|---|---|---|
| Lives | in this chat app (an artifact) | in the Parachute app (phone, computer, browser) and, once approved, in Claude and other MCP Apps hosts | on any static host or your own domain |
| Is | one HTML page the chat app keeps | one record in the vault, of type \`parachute/applet\`, with its code in its body | a web app you host yourself (React, plain HTML/JS, any npm libraries) |
| You make it with | the chat app's own page or artifact tool | \`create-record\`; you change it with \`update-record\` | any coding tool or web builder, signing in via OAuth 2.1 + PKCE |
| It reads and writes through | this connector's tools, on each viewer's own connection | the app's kit, only in the folders it asks for | the vault's REST (or MCP) API with a Bearer token for one vault |
| It runs | when opened | after the person taps Allow on its card in the app; a change asks again | for any visitor who signs into their Parachute hub and approves it |

## Choose

1. **The person said where** ("an artifact", "a page here", "in my Parachute app", "an applet", "on my phone", "a website", "on my own domain"): do that.
2. **Wanting a different look is not a reason to leave Parachute.** You can change the whole app's look or a setup's look (${lookLink}), or give one applet its own colours, fonts, and CSS (${links.applet}, "Your own style").
3. **This chat app can't build a page that calls a connector** (most apps other than Claude today, and any coding
   agent or local model): an applet (or a standalone website if they want their own hosted site). Don't write an in-chat page that can't reach the vault.
4. **Otherwise go by use.** Something to look at now, an idea to try, a view to keep beside this conversation (when this host's pages can call the connector live): a live
   page. Something they will open most days, on their phone, without opening a chat, or beside their other applets:
   an applet. A public site, custom domain, third-party npm packages, or live external APIs/network access: a standalone website.
5. **Still unsure: ask once**, in one sentence: "Should this live here in our chat, or in your Parachute app?"
   Recommend the app for anything they will come back to; a page here is for a look right now. Say the question in
   their words: never "artifact" or "applet" unless they said it.

Making an applet needs a connection with admin for the whole vault. Without it, offer a live page where this host can
make one, else tell the person an applet needs admin.

Then follow the recipe: ${links.livePage} for a live page, ${links.applet} for an applet, or ${websiteLink} for a standalone website. Read it before you write
any code; each has rules a guess gets wrong.

## Turning one into the other

Only the screen is rebuilt; the records stay where they are. Offer it once, in one sentence, and don't convert
unasked.

- A page into an applet: when they keep coming back to the page, want it on their phone or outside this chat app, or
  use another AI as well.
- An applet into a page: when they want a quick, different cut of the same records in this chat, or to try a change
  before it goes into the applet.

## Either way

- Use the vault's own types and field names (\`list-types\`); don't invent fields a record doesn't have.
- Keep state in fields (\`fields: { status: "done" }\`), not in the body, so every screen and every AI reads the same
  value.
- Changing a screen someone already has: read it first, change only what they asked for, and say what changed.
- When the same screen is in both places, say so ("It is in your Parachute app and here; I changed both"), and
  change both or say which one you left.
`;
}

/** The live-page recipe, without its heading. */
export const LIVE_PAGE_RECIPE = `A live page is one self-contained HTML artifact that calls this connector each time someone opens it. It reads and
writes on the viewer's own connection; the page never sees a key. Guide with a working example:
https://parachute.computer/docs/use/claude-artifacts/

## Declare what it uses

Declare only the tools the page calls, under the connector's display name (the name this connector has in the
viewer's Claude): \`query-records\` to read, \`update-record\` to change, \`create-record\` if it adds.

## Read

- \`watchTool(server, "query-records", input, handler)\` for what is on screen: read-only, cached, and read once
  when the page opens (no interval; see "Keep it current").
- Filter by \`type\` (tasks: \`{ type: "task" }\`), \`path_prefix\` or \`fields\`. The \`vault-guide\` skill lists this
  vault's types and fields; use its names and words on the page.
- The reply's first text block is JSON (the page reads it as \`payload\`): one record for \`id\`, an array, or
  \`{ records, next_cursor }\` when it pages. Handle both list shapes. A missing record is a refusal
  (\`not_found\`).
- A record has \`id\`, \`path\`, \`types\`, \`tags\`, \`fields\`, \`body\` and \`updatedAt\`. Its name is the last part of
  its \`path\`; there is no \`title\`.

## Write

- Only on a click: \`callTool(server, "update-record", { id, fields, if_updated_at: record.updatedAt })\` (or \`body\`
  for the text). The token is the record's \`updatedAt\` as you read it, not \`updated_at\`.
- Then \`invalidate\` the reads. A conflict means the record changed elsewhere: read it again and show the new value.
  Never \`force\`.
- A refusal rejects with \`tool_error\` (in a watch: an error event). \`error.result.structuredContent\` has its
  \`error_type\` (\`conflict\`, \`not_found\`) and a \`message\`; say it in words. \`error.message\` is raw JSON: never
  show it.
- Writes need a viewer whose connection may write; a read-only viewer still sees the page.

## Keep it current

An open page isn't told when a record changes elsewhere (another chat, the Parachute app, another AI). It sees the
change when it reads again. By default a page reads when it opens and has no interval; it needs only this:

- A line that says when it last read ("Updated 4:12 pm", "Updated 2 min ago"): \`result.cache.storedAt\` when the
  result has a \`cache\` marker, else the time it arrived. Redraw the line every few seconds so the age stays true.
- Beside it, a Refresh button that calls \`invalidate\`: every watch reads again at once.
- Its own edits: after a write, \`invalidate\` so the page shows what it just changed.

A page that sits open for a long time may call for auto-refresh instead: one that other AIs or devices keep changing
(a shared board, or a todo list the person works through in another chat). Don't add it unasked. Ask in one plain
sentence, with the cost, for example: "This board changes from other places. Want it to refresh by itself every 30
seconds? It makes one call each time while the tab is showing." If they say yes, pass the interval as the watch's
fifth argument, its options, not part of \`input\`: \`{ refetchInterval: 30000 }\`. Keep the Refresh button and the
Updated line.

What was measured in claude.ai (2026-11-27):

- A watch with no interval reads once, at load, and again only on \`invalidate\`. Window focus alone does nothing.
- Thirty seconds is the fastest interval allowed; a lower number is raised to it.
- A hidden tab pauses its reads and catches up within about a second when the person comes back. Don't add a focus or
  visibility handler.
- \`invalidate(server, tool)\` reads every watch on that tool again.

Whatever the page's reads, handle a failure by \`error.code\`. Lost access or the viewer's no (\`needs_reauth\`,
\`server_not_connected\`, \`approval_required\`, \`blocked_by_policy\`, \`consent_required\`, \`not_in_manifest\`):
clear the rows and say what to do. \`tool_error\`: the vault refused; keep the rows and say its reason. Anything
else (a timeout, \`server_unavailable\`): keep the last rows and say "Couldn't refresh" beside the time.

When a read brings a change made elsewhere, mark that row for a moment so the person sees what moved. Don't redraw a
row while the person is typing in it; redraw when they leave it.

## Keep it plain

One page, the vault's own names, no invented fields. Empty sections are normal for a viewer who hasn't connected
this vault or declined the first call; say so on the page.
`;

/** The example applet in the recipe: the record's code, as it is written into `body`. */
export const APPLET_EXAMPLE_CODE = `import { useEffect, useState } from "react";
import { Empty, Field, List, Loading, Page, Problem, ready, toast, vault, when } from "parachute";

type Task = { id: string; path: string; updatedAt: string | null; fields?: { status?: string; due?: string } };

export default function Tasks() {
  const [tasks, setTasks] = useState<Task[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const load = () =>
    vault.queryRecords({ pathPrefix: "Tasks/", includeFields: true }).then((found: Task[]) => { setTasks(found); setError(null); }, setError);
  useEffect(() => { ready().then(load); }, []);
  const add = async (title: string) => {
    if (!title.trim()) return;
    try {
      await vault.createRecord({ path: \`Tasks/\${title.trim()}\`, body: "", fields: { status: "open" } });
    } catch {
      toast("Not added: is there one by that name?", { error: true });
    }
    await load();
  };
  const tick = async (task: Task) => {
    try {
      await vault.updateRecord(task.id, { if_updated_at: task.updatedAt, fields: { status: "done" } });
      toast("Done");
    } catch {
      toast("Not saved: it changed somewhere else", { error: true });
    }
    await load();
  };
  const open = (tasks ?? []).filter((t) => t.fields?.status !== "done");
  return (
    <Page title="Tasks" onRefresh={load}>
      <Field label="Add a task" placeholder="What needs doing?" action="Add" onAction={add} />
      {error ? <Problem error={error} onRetry={load}>Couldn't read your tasks.</Problem>
        : tasks === null ? <Loading />
        : open.length === 0 ? <Empty>Nothing open.</Empty>
        : <List label="Open" rows={open.map((t) => ({
            key: t.id, title: t.path.replace("Tasks/", ""), aside: t.fields?.due ? when.short(t.fields.due) : undefined,
            check: false, onPress: () => tick(t),
          }))} />}
    </Page>
  );
}
`;

/** The example applet's record, as the one `create-record` call that makes it. */
export const APPLET_EXAMPLE = {
  path: "Parachute/Applets/Tasks",
  extension: "tsx",
  types: ["parachute/applet"],
  fields: {
    contract: 2,
    slug: "tasks",
    name: "Tasks",
    glyph: "✓",
    note: "what's open, a line to add one, a tap to tick one done",
    access: [{ vault: "here", allow: [{ path: "Tasks/", verbs: ["read", "create", "update"] }] }],
    opens: [{ type: "task", path: "Tasks/" }],
  },
  body: APPLET_EXAMPLE_CODE,
} as const;

/**
 * Make it look like Parachute (T-476; craft rules T-685). Kit parts handle interactive controls, theme
 * tokens, and Light/Dark/Daylight support; one small scoped `<style>` block built strictly on theme tokens handles
 * spatial hierarchy (compact KPI strips, "Right Now" focal spotlight, desktop master-detail split-pane collapsing to a
 * phone `<Drawer>`). Every worked exemplar is checked by the app's own checker (`scripts/check-applet.ts --strict`).
 */
export function appletLook(links: AppletLinks): string {
  return `## Make it look like Parachute

Parachute's kit parts (\`Page\`, \`Button\`, \`Tabs\`, \`Search\`, \`Drawer\`, \`Fields\`, \`Write\`, \`Note\`, \`Meter\`, \`Tag\`, \`Choice\`, \`toast\`) give you accessible controls, theme tokens, and automatic Light, Dark, and Daylight support. **Kit parts handle controls; your scoped layout CSS handles spatial hierarchy.**

Do **not** dump \`<Figure>\`, \`<Field>\`, and \`<List>\` into one narrow stacked column unless the person explicitly asked for a bare list. Every day-one applet should feel calm, scannable, and purposefully composed on both a phone (\`390px\`) and a computer (\`1280px\`) — using **one small scoped \`<style>\` block built strictly on theme tokens** plus kit parts for all interactive controls. Before you write an element or a style, check the catalogue: ${links.parts} lists every part with when to use it, what to use instead, its props and an example. Whole applets to copy from: ${links.examples}.

### The 7 craft rules (Light, Dark & Daylight)

1. **One focal action in \`<Page aside>\` — never an empty inline form above the list.**
   Put the main creation flow (\`Log session\`, \`Add book\`, \`New entry\`) in \`<Page aside={<Button kind="primary">…</Button>}>\` opening a \`<Drawer>\`. Keep the top of the screen dedicated to what matters *right now*. Use \`<Page wide>\` whenever the screen has metrics, cards, or two columns.
2. **Compact KPI strips, never orphan 2+1 \`<Figure>\` stacks.**
   On a phone, three tall stacked \`<Figure>\` cards push real content below the fold; on a standard \`<Page>\`, \`pa-grid\` wraps 3 figures into an awkward 2+1 row. Use a compact token-styled strip (\`grid-template-columns: repeat(3, minmax(0, 1fr))\` or \`repeat(2, 1fr)\` on narrow phones) with \`font-variant-numeric: tabular-nums\` and crisp \`16×16\` inline SVG icons (\`stroke="currentColor"\`, \`fill="none"\`).
3. **One "Right Now" focal block at the top.**
   Surface the single highest-signal item above the list: today's next session, today's habit progress ring, or currently reading books with inline progress. Style callouts with \`background: var(--accent-fill)\`, \`border: var(--border-w) solid var(--card-border)\`, and \`border-left: 4px solid var(--accent-solid)\`.
4. **Master-detail split on desktop, \`<Drawer>\` on phone.**
   Don't waste half of a \`1280px\` desktop screen on a single narrow list. Use a responsive two-column grid (\`grid-template-columns: minmax(290px, 360px) minmax(0, 1fr)\`) that shows the selected item's detail workspace on desktop and collapses cleanly to 1 column + \`<Drawer>\` below \`860px\`.
5. **Pair the three bundled fonts intentionally.**
   - \`var(--display)\` (Fraunces): page titles, KPI numbers, section/dossier headings.
   - \`var(--serif)\` (Literata): notes, reflections, pull-quotes, session excerpts (\`line-height: 1.55\`).
   - \`var(--sans)\` (Instrument Sans): labels, metadata, timestamps, buttons, compact cards.
6. **Build Daylight-proof & theme-token-pure from line one.**
   Never hardcode hex/RGB colours, pixel font sizes, or custom transition durations. Use only theme tokens (\`--ground\`, \`--surface\`, \`--fill\`, \`--tint\`, \`--accent-fill\`, \`--ink\`, \`--ink-muted\`, \`--accent\`, \`--primary\`, \`--accent-solid\`, \`--on-accent\`, \`--accent-text\`, \`--line\`, \`--line-strong\`, \`--card-border\`, \`--current-bg\`, \`--current-ink\`, \`--border-w\`, \`--divider-w\`, \`--radius-card\`, \`--radius-control\`, \`--radius-pill\`, \`--shadow-card\`, \`--s1\`–\`--s6\`, \`--fs-*\`, \`--t-*\`, \`--ease-*\`).
   - **Daylight check:** In Daylight (\`data-daylight="true"\`), \`--surface\`, \`--fill\`, and \`--accent-fill\` collapse to \`#ffffff\`, and \`--line\`/\`--accent-solid\` collapse to \`#000000\`. Always give cards and tiles \`border: var(--border-w) solid var(--card-border)\`, invert badges/avatars inside selected rows under \`:root[data-daylight="true"]\`, and distinguish SVG progress tracks from active arcs by **stroke weight** (e.g. \`strokeWidth="2"\` track vs \`strokeWidth="6"\` active arc), never colour alone.
   - **Phone touch targets:** Inside \`@media (max-width: 640px)\`, ensure \`.pa-search, .pa-field input, .pa-tab, .pa-seg > button, .pa-button { min-height: 44px; }\` and interactive rows have \`min-height: 44px\`.
7. **Vault data modeling rules (zero runtime 400/403 surprises).**
   - **Keep \`fields\` flat:** The applet vault bridge (\`fieldsOf\`) accepts plain values (\`string | number | boolean\`, or \`null\` to remove a field) and flat arrays of strings, numbers or booleans (no \`null\`, 100 items at most: trim old ones, e.g. \`doneDays.slice(-60)\`). **Never** store nested objects inside \`fields\` (e.g. \`history: { "2026-12-17": true }\` fails with \`400 bad_params\` on create/update).
   - **Types/tags on write:** Only pass \`types\`/\`tags\` declared in \`fields.opens\` for that folder; put freeform user labels or topics in \`fields\` (e.g. \`fields.topic\` or \`fields.themes\`).
   - **Dates without \`Intl\`/\`Date\` getters:** Show dates with \`when.short(t)\`, \`when.day(t)\`, or \`when.date(t)\`. Today as a field holds it is \`when.stamp(Date.now()).slice(0, 10)\` ("2026-12-17"); dates of that shape compare as text. A weekday's first letters are \`when.date(key).slice(0, 2)\` (never \`when.short(t).slice(…)\`: yesterday's says \`"Ye"\`). Never \`getFullYear\`, \`toISOString().slice\`, \`toLocaleDateString\` or \`Intl\`.

### Quick layout cookbook

| Pattern | Token-safe CSS |
|---|---|
| 3-up KPI strip | \`display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: var(--s3);\` |
| Desktop split-pane | \`display: grid; grid-template-columns: minmax(290px, 360px) minmax(0, 1fr); gap: var(--s5); align-items: start;\` (stack at \`@media (max-width: 860px)\`) |
| Card grid | \`display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 300px), 1fr)); gap: var(--s4);\` |
| Elevated surface | \`padding: var(--s4); background: var(--surface); border: var(--border-w) solid var(--card-border); border-radius: var(--radius-card); box-shadow: var(--shadow-card);\` |
| Pull-quote / spotlight | \`padding: var(--s3) var(--s4); background: var(--accent-fill); border: var(--border-w) solid var(--card-border); border-left: 4px solid var(--accent-solid); border-radius: var(--radius-card);\` |
| Monochrome SVG icon | \`<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">…</svg>\` |

### Parts for common asks

| They ask for | Build it with |
|---|---|
| a status tag, a coloured label, a pill | \`<Tag>Active</Tag>\` in a row's \`meta\` or \`aside\`; \`<Tag wants>Overdue</Tag>\` for the one that wants them, or \`under: "Overdue"\` across the foot of a row that wants them as a whole. A tag is always a word: colour alone never carries meaning. |
| big numbers, a dashboard | A compact token-styled KPI strip (see the cookbook above) so metrics sit side by side above the fold; or \`<Figure label="Overdue" value={1} />\` in a \`pa-grid\` on \`<Page wide>\`. |
| a progress bar | \`<Meter value={3} of={5} label="Stretch: 3 of 5" />\`, with the numbers in words beside it (\`<Row quiet>\`), or a Daylight-safe inline SVG ring with distinct track vs arc stroke weights. A run of days is \`<Days counts={…} />\`. |
| two things on one line, a word at each end | \`<Row>\` (\`quiet\` for the small line under a title) inside a \`Card\` or \`Drawer\`, or scoped token CSS grid/flex for multi-column layouts and custom cards. |
| a board, kanban, columns | \`<Page wide>\`, a \`pa-grid\` (or responsive CSS grid), one \`List\` per column; a row's \`onPress\` opens a \`Drawer\` that moves it. |
| a detail workspace, a panel, a popup | Desktop master-detail split-pane collapsing to a \`Drawer\` on phone; creation flows in \`<Page aside>\` opening a \`Drawer\`. |
| a form; a date, number or choice to pick | \`Fields\` (\`kind\`: \`date\`, \`number\`, \`choice\`, \`yesno\`, \`text\`), each changed where it stands. One line with its button: \`Field\`. Longer text: \`Write\`. |
| a table | \`Table\`. |
| a week, a calendar | A \`List\` per day, its label \`when.day(date)\` (it says "Today"), in a \`pa-grid\`, or a 7-day cadence dot grid. |
| tabs, filters | \`Tabs\`. |
| "make it pretty", dark, blue, rounded, or a brand style | The look is the person's, set once for the whole app. By default (when they didn't ask for a specific style), build on the parts and theme tokens with no hardcoded colour, font, size, corner or shadow of your own. When they ask to change the app's look (or say yes to "It follows your Parachute look; want me to change the look itself?"), read and update \`Parachute/Theme\` directly (\`docs {topic: "build/change-the-look"}\`) — it restyles the app and every applet live. When they ask for a style meant for this one applet alone, follow **Your own style** below. |

\`Tag\`, \`Figure\`, \`Meter\` and \`Row\` are the app's level 12: an applet that uses one gives its record \`"needs": 12\`,
so an older app asks the person to update instead of breaking.

### Your own style

Keep the Parachute look as the **default** whenever the person hasn't asked for a specific style. When they *do* ask
for their own colours, typography, brand, or bespoke layout:

- If they want that look across the app or a setup, update \`Parachute/Theme\` or the setup's \`theme\` instead (\`docs {topic: "build/change-the-look"}\`).
- For a style meant for this one applet alone, start by overriding the theme's variables on \`body\` inside your \`<style>\` (every kit part — \`Button\`, \`List\`, \`Drawer\`, \`toast\` — follows them automatically), then write custom CSS, colours, typography, and layout freely (your CSS sits outside the kit's cascade layers and wins):

\`\`\`css
:root:not([data-daylight="true"]) body { --primary: #2f5470; --accent: #2f5470; }
@supports (color: light-dark(CanvasText, Canvas)) {
  :root:not([data-daylight="true"]) body { --primary: light-dark(#2f5470, #8fbad3); --accent: light-dark(#2f5470, #8fbad3); }
}
\`\`\`

Follow four rules whenever you write custom styling:

1. **Daylight:** wrap custom colours (including theme variable overrides on \`body\`) in \`:root:not([data-daylight="true"])\`, so Daylight stays legible black on white.
2. **Light and dark contrast:** give every custom colour a plain value first, and its light and dark pair only inside \`@supports (color: light-dark(CanvasText, Canvas))\`, as above (an older WebView drops a whole rule that uses \`light-dark()\` bare). Keep text readable: set text and background together, or take both from theme variables.
3. **Still / reduced motion:** animate only on the theme's motion times, or guard animations behind \`still()\` / \`@media (prefers-reduced-motion: reduce)\`.
4. **Nothing fetched:** fetch nothing from external networks — no CDN fonts, external stylesheets, or remote image URLs (the frame blocks all network requests). Embed custom fonts or images as \`data:\` URLs or inline SVG.

Check before you save. None of these is in the code:

- \`<button>\`, \`<input>\`, \`<select>\`, \`<textarea>\`, \`<ul>\`, \`<ol>\`, \`<a>\`, \`<h1>\`, \`<main>\`: each has a part.
- a hex, \`rgb()\` or named colour, a \`font-size\`/\`fontSize\` outside \`var(--fs-…)\`, a raw \`font-family\` outside \`var(--display|--serif|--sans|--mono)\`, or \`border-radius: 999px\` (use \`var(--radius-pill)\`) — unless the person asked for a style of their own; then follow **Your own style** above.
- a transition time or curve of your own that ignores still/reduced-motion; an external font/image URL; an \`<img>\` without \`width\` and \`height\`.
- your own "Loading…" or error text: \`Loading\`, \`Problem\` and \`toast\` say those.
`;
}

/** The applet recipe, without its heading. `links`: where its parts catalogue and worked examples are on this channel. */
export function appletRecipe(links: AppletLinks): string {
  return `An applet is a small screen in the Parachute app, and it is **one record** in the vault. You make it with
\`create-record\` and change it with \`update-record\`. There is no build step: the app reads the record, shows the
person a card with what it asks for, and runs it after they tap **Allow**. You can't allow it for them.

Making, changing or deleting an applet needs a connection with **admin** for the whole vault: an applet is code
that runs in the app. A write connection is refused (\`applet_needs_admin\`), a key limited to some tags with
\`builtin_class_forbidden\`; tell the person it needs admin
(\`docs {topic: "fix/needs-admin"}\`) and don't try another way round. Using an applet needs no admin.

**Vocabulary:** **theme** (tokens) → **parts** (the kit) → **components** (vault records) → **applets** (screens) →
**setups** (which applets, where: the bar and its groups); styles use **theme tokens** and **your own CSS**.

## The record

| Part | What goes in it |
|---|---|
| \`path\` | \`Parachute/Applets/<Name>\` (keep new applets here; legacy top-level \`Applets/\` records keep working — don't auto-move existing ones, since signed approvals hash the path) |
| \`extension\` | \`"tsx"\`. Without it the record is a markdown note and never runs. |
| \`types\` | \`["parachute/applet"]\`: the type is what makes it an applet |
| \`fields\` | the manifest: its slug, its name and the folders it may use |
| \`body\` | the code: one TSX module whose default export is a React component |

## The manifest (\`fields\`)

\`\`\`json
{
  "contract": 2,
  "slug": "tasks",
  "name": "Tasks",
  "glyph": "✓",
  "note": "what's open, a tap to tick one done",
  "access": [{ "vault": "here", "allow": [{ "path": "Tasks/", "verbs": ["read", "update"] }] }]
}
\`\`\`

- \`contract\` is always \`2\`. \`slug\` is short kebab-case (\`a-z\`, \`0-9\`, \`-\`), unique among the vault's applets: a taken one is refused (\`applet_id_taken\`, field \`metadata.slug\`). \`name\` is one
  line, 40 characters at most. \`glyph\` (one character) and \`note\` (120 characters at most) are optional.
- \`access\` is what it may touch: one entry, \`vault\` always \`"here"\`, and up to 8 folders (each ends in \`/\`, or its
  own settings record \`Parachute/Settings/<Name>\` at level 15) with any of \`read\`, \`create\`, \`update\`. There is no
  \`delete\`. Ask for the least that works: every line is on the card the person reads. An applet that uses no folder
  leaves \`access\` out.
- The other keys are \`opens\`, \`screens\`, \`search\`, \`reach\`, \`needs\`, \`app\`, \`services\`, \`offline\`, \`signals\`,
  \`settings\` and a few more (under "More", and in the full guide). **A key the type doesn't know is refused**: no
  \`description\`, \`version\`, \`permissions\` or \`icon\`.

## The code (\`body\`)

- Import from \`"react"\` and \`"parachute"\` (the app's kit), plus \`"yaml"\` (level 16), your own \`./name\` files
  (level 13), or a vault \`"component:<slug>"\`. No other npm packages, no \`fetch\`, no \`localStorage\`: the frame has
  no network and no storage of its own.
- Start with \`ready()\`, then read: \`vault.queryRecords({ pathPrefix: "Tasks/", includeFields: true })\` gives
  \`[{ id, path, updatedAt, tags, fields }]\`, 50 a page by default (and with \`includeBody: true\` or \`includeLinks\`),
  or up to 500 for field/path listings (\`limit: 500\`; \`offset\` for more). \`vault.getRecord(idOrPath)\` gives one,
  with its body.
- Write with \`vault.createRecord({ path, body, types?, tags?, fields? })\` and
  \`vault.updateRecord(id, { if_updated_at: record.updatedAt, if_body_rev?, fields?, body? })\`. \`if_updated_at\` is
  required (pass \`if_body_rev\` when replacing a body you read). A rejection with \`status: 409\` means it changed
  elsewhere: read again.
- A record the applet adds gets its type from \`opens\` (under "More"), not from the write: \`types\` or \`tags\`
  that \`opens\` doesn't name for that folder are refused (\`status: 403\`), so leave them out or name them there.
- A record's name is the last part of its \`path\`; there is no \`title\`.
- An applet never deletes, never changes another applet or any code record, and reaches nothing outside its folders.

## The parts (from \`"parachute"\`)

Draw interactive controls with these; they follow the person's theme (Light, Dark and Daylight). Don't write a raw
\`<input>\` or \`<button>\` where a part fits. Use one small scoped \`<style>\` block built strictly on theme tokens for
spatial layout (below); when the person asks for a custom look, follow **Your own style** below.

| Part | Props |
|---|---|
| \`<Page title onRefresh>\` | the screen. \`onRefresh\` is your load function: pull down to read again |
| \`<List label rows />\` | a row is \`{ key, title, meta?, aside?, under?, glyph?, check?, onPress? }\`: \`meta\` a line under the title, \`aside\` a word at the right, \`under\` words across its foot for what wants the person ("Overdue"), \`check: false\` an empty circle to tick and \`true\` a tick. A row with \`onPress\` is a button |
| \`<Field label placeholder? action onAction />\` | one line to write on, with its button: \`onAction(text)\` on the button or Enter. It clears itself after |
| \`<Button kind? onClick>\` | \`kind="primary"\` for the one main action. It takes \`onClick\`, not \`onPress\` |
| \`<Empty>\`, \`<Loading>\`, \`<Problem error onRetry>\` | nothing yet, reading, and what went wrong with Try again |
| \`<Card title>\`, \`<Tabs label tabs current onChange />\` | a block apart; places to switch between (\`tabs: [{ key, label }]\`) |
| \`<Figure label value note? />\`, \`<Tag wants?>\`, \`<Meter value of label />\`, \`<Row quiet?>\` | a figure that matters; a status as a word; how far along; things on one line (level 12: give the record \`"needs": 12\`) |
| \`toast(text, { error? })\` | a short word after an action |
| \`when.short(t)\`, \`when.day(t)\`, \`when.full(t)\` | every date and time. Never format one yourself |

These are the ones most applets need. Every part (\`Drawer\`, \`Fields\`, \`Table\`, \`Days\`, \`Search\`, \`Write\`, \`Note\`,
\`Attachments\`, \`Gallery\`, \`Player\`, \`useSettings\` and the rest), with its props: ${links.parts}. A part or prop
that isn't there doesn't exist; don't guess.

## Your own parts, and big applets

- **A part of your own, used in one applet:** a small component in the same file, on the theme tokens (below).
- **The same part in a second applet:** make it a component, a record of its own at \`Parachute/Components/<Name>\`, of
  type \`parachute/component\` (\`fields: { contract: 1, slug, name, glyph? }\`, its code in \`body\`, extension \`tsx\`),
  in the same vault as the applets that use it. An applet imports it by its slug, as it imports a part:
  \`import SeedOrder from "component:seed-order"\`. The app shows the person their own components on its Parts page, each
  with that line. A component imports no other component.
- **A big applet (a few hundred lines and up):** a folder. Its main record is the applet (\`Parachute/Applets/Reading\`);
  its files sit beside it, each a record in the folder named after it, with no types or tags
  (\`Parachute/Applets/Reading/shelf\`, extension \`tsx\`; \`Parachute/Applets/Reading/styles\`, extension \`css\`), and
  nothing else is kept in the folder. The main record imports them by path: \`import { Shelf } from "./shelf"\`, \`import
  "./styles.css"\`. A name is lower-case letters, digits and dashes (40 at most), one level deep, 24 files at most; a
  file imports \`react\`, \`parachute\` and the other files, never a component. Give the record \`"needs": 13\`. A change
  to any file is a change to the applet: the card asks again, and lists the files. It opens in the Parachute app and,
  once approved, in an AI's chat as one record does (the MCP App view carries its files).
- **A part many people's applets need** goes into the kit itself, by the app's own steps ("Adding a part" in the app's
  [PARTS.md](https://github.com/ParachuteComputer/parachute/blob/next/docs/PARTS.md#adding-a-part)). Say so to the person rather than drawing it by hand in every applet.

${appletLook(links)}
## A whole one

\`\`\`json
create-record ${JSON.stringify({ ...APPLET_EXAMPLE, body: "<the code below, as one string>" }, null, 2)}
\`\`\`

\`\`\`tsx
${APPLET_EXAMPLE_CODE}\`\`\`

## After you write it

1. Read the reply. A \`warnings\` entry with code \`applet_manifest\` means the app won't run it as written, or runs
   part of it wrong; it says why (the manifest, and the code: a syntax error and where, an import or a part no applet
   has). Fix it before you tell the person it is ready. \`check-applet { id }\` checks it again without writing;
   \`check-applet { body, extension, fields }\` checks code before you write it.
2. Tell the person: it is in their Parachute app's list of applets; the first time they open it a card says what it
   asks for (here: *Read, add and change notes in Tasks/*), and it runs once they tap Allow. Give them the reply's
   \`link\`: it opens the applet in their Parachute app. (No \`link\`: this Parachute has no web app; say its name.)
3. If the code doesn't compile or throws while starting, the app shows them one line saying why. Ask them for it.

## Changing one

1. Find it: \`query-records { type: "parachute/applet", include_fields: true }\`. Read it:
   \`query-records { id: "<its id>", include_body: true }\`, or only the part you need: \`{ id, find: "<a name>" }\`
   lists the lines holding it and \`{ id, lines: { from, to } }\` reads them, numbered. Change the code that is there;
   don't start over.
2. The code: \`update-record { id, if_updated_at: <its updatedAt>, body_edit: [{ old_text, new_text }, …] }\` for small
   changes (several in one call; \`{ from, to, text }\` replaces those lines using \`if_body_rev\` from the lines/find read;
   the reply shows the changed lines and new \`body_rev\`), or \`body\` for the whole file.
3. The manifest: \`fields\` merge at any depth (JSON Merge Patch), so send only what changes:
   \`fields: { note: "new words" }\`. \`null\` removes a key. A list (\`access\`, \`opens\`) is replaced whole, or
   changed by key with \`{ add: [...], remove: [...] }\`. \`replace_fields: true\` replaces every field: then send them all.
4. Tell the person what changed, and that the app will show its card again before the new version runs: changed
   code, or a new ask, always needs their Allow. Say so when a change widens \`access\`. Give them the reply's
   \`link\` again.

Leave alone what isn't yours to change: the person's approvals (\`Parachute/Approvals/\`), their setups
(type \`parachute/setup\`, wherever they are) unless they ask for a pin or a home, and other applets.

## Putting it on their bar

Only when the person asks. Their bar lives in a setup: a \`parachute/setup\` record (new ones go at \`Parachute/Setups/<slug>\`; older
ones may be at \`Parachute/Bundles/<slug>\`).
Read theirs first (\`query-records { type: "parachute/setup", include_fields: true }\`) and change only the lists you mean to:

\`\`\`json
update-record {
  "id": "<their setup's id>",
  "if_updated_at": "<its updatedAt>",
  "fields": {
    "bar": [{ "screen": "home" }, { "vault": "<vault name>", "applet": "tasks" }],
    "groups": [{ "name": "Garden", "glyph": "🌱", "places": [{ "vault": "<vault name>", "applet": "seeds" }, { "vault": "<vault name>", "applet": "harvest" }] }]
  }
}
\`\`\`

- \`bar\` is the spots in order. A spot, and each of a group's \`places\`, is one of: an applet (its \`slug\` as \`applet\`, the
  vault's name as \`vault\`, and the hub's address as \`hub\` as their setup's other spots give it), a screen of the app (\`screen\`: \`"home"\` or \`"connect"\`), or a \`shipped\` one.
- \`groups\` gathers several places under one \`name\` (and an optional one-character \`glyph\`).
- Both are lists, so the one you send replaces the old one whole: send every spot, not just the new one. Any other key
  is refused.
- A setup also takes an optional top-level \`theme\` field to skin just that setup over the personal look: \`docs {topic: "build/change-the-look"}\`.

## More

- Every part, with when to use it, its props and an example: ${links.parts}. Three whole applets (a practice desk
  with KPI strip, spotlight and split-pane; a daily rhythm tracker with SVG progress ring and 7-day cadence grid; a
  minimal task list): ${links.examples}.
- \`opens: [{ "type": "task", "path": "Tasks/" }]\`: records the applet adds in that folder get that type, and
  one tapped elsewhere in the app opens in this applet. The card says both.
- Asks of the app (\`app\`: \`open\`, \`links\`, \`save\`, \`attach\`, \`storage\`), several screens, search,
  voice notes, saved state, offline folders and every part of the kit are in the app's own guide
  ([WRITE-AN-APPLET.md](https://github.com/ParachuteComputer/parachute/blob/next/docs/WRITE-AN-APPLET.md)) and parts
  reference ([PARTS.md](https://github.com/ParachuteComputer/parachute/blob/next/docs/PARTS.md)).
`;
}

/** The recipe as the \`docs\` tool serves it: its companions are docs topics. */
export const DOCS_APPLET_LINKS: AppletLinks = { parts: `\`docs {topic: "${BUILD_TOPICS.parts}"}\``, examples: `\`docs {topic: "${BUILD_TOPICS.examples}"}\`` };
/** The applet recipe as the \`docs\` tool serves it. */
export const APPLET_RECIPE = appletRecipe(DOCS_APPLET_LINKS);

// ---------------------------------------------------------------------------------------------------------------------
// Three worked examples (T-476; craft examples T-685): whole applets to copy from, leading with high-craft
// responsive layouts (Practice Desk and Rhythm Grid) plus the minimal bare-list Tasks shape. Each is checked by the
// app's own checker with no finding (\`npx vite-node scripts/check-applet.ts … --strict\` in ParachuteComputer/parachute)
// and verified in the live Parachute shell across Light, Dark, and Daylight; the contract suite writes each through the
// door with no warning.
// ---------------------------------------------------------------------------------------------------------------------

/** Practice Desk: `<Page wide>` with focal `<Page aside>` drawer creation, compact 3-up KPI strip, spotlight callout,
 *  and desktop master-detail split-pane collapsing to a phone `<Drawer>`. */
export const PRACTICE_DESK_EXAMPLE_CODE = `import { useEffect, useState } from "react";
import { Button, Drawer, Empty, Fields, Loading, Note, Page, Problem, ready, Search, Tag, toast, vault, when, Write } from "parachute";

type Client = { id: string; path: string; updatedAt: string | null; body?: string; fields?: { status?: string; focus?: string; nextSession?: string } };
type Session = { id: string; path: string; updatedAt: string | null; body?: string; fields?: { client?: string; date?: string; status?: string; followUp?: string; followUpDone?: boolean } };

const titleOf = (p: string, prefix: string) => p.replace(prefix, "");
const today = () => when.stamp(Date.now()).slice(0, 10);
const initials = (s: string) => s.split(/\\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]?.toUpperCase() ?? "").join("") || "?";

const CSS = \`
.pd-wrap { display: grid; gap: var(--s4); }
.pd-kpis { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: var(--s3); }
.pd-kpi { display: grid; gap: var(--s1); padding: var(--s3) var(--s4); background: var(--surface); border: var(--border-w) solid var(--card-border); border-radius: var(--radius-card); box-shadow: var(--shadow-card); }
.pd-kpi-l { display: flex; justify-content: space-between; align-items: center; font: 600 var(--fs-label)/1.2 var(--sans); color: var(--ink-muted); }
.pd-kpi-v { font: 600 var(--fs-title)/1.05 var(--display); color: var(--ink); font-variant-numeric: tabular-nums; }
.pd-spot { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--s3); padding: var(--s4); background: var(--accent-fill); border: var(--border-w) solid var(--card-border); border-left: 4px solid var(--accent-solid); border-radius: var(--radius-card); }
.pd-split { display: grid; grid-template-columns: minmax(280px, 350px) minmax(0, 1fr); gap: var(--s5); align-items: start; }
.pd-rail { display: grid; gap: var(--s2); min-width: 0; }
.pd-pane { display: grid; gap: var(--s4); padding: var(--s5); background: var(--surface); border: var(--border-w) solid var(--card-border); border-radius: var(--radius-card); box-shadow: var(--shadow-card); min-width: 0; }
.pd-row { display: grid; grid-template-columns: 36px minmax(0, 1fr) auto; align-items: center; gap: var(--s3); min-height: 52px; padding: var(--s3); background: var(--surface); border: var(--border-w) solid var(--card-border); border-radius: var(--radius-card); cursor: pointer; }
.pd-row-on { background: var(--current-bg); border-color: var(--accent-solid); color: var(--current-ink); }
.pd-av { display: inline-grid; place-items: center; width: 36px; height: 36px; border-radius: var(--radius-pill); background: var(--fill); border: var(--border-w) solid var(--line-strong); font: 600 var(--fs-label)/1 var(--sans); color: var(--ink); }
.pd-row-on .pd-av { background: var(--accent-solid); border-color: var(--accent-solid); color: var(--on-accent); }
:root[data-daylight="true"] .pd-row-on .pd-av { background: var(--current-ink); border-color: var(--current-ink); color: var(--current-bg); }
.pd-name { font: 600 var(--fs-body)/1.3 var(--sans); display: block; }
.pd-sub { font: 400 var(--fs-small)/1.3 var(--sans); color: var(--ink-muted); display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pd-row-on .pd-sub { color: inherit; }
.pd-note { padding: var(--s3) var(--s4); background: var(--ground); border: var(--border-w) solid var(--card-border); border-radius: var(--radius-card); font: 400 var(--fs-body)/1.55 var(--serif); }
.pd-desk { display: grid; }
@media (max-width: 860px) { .pd-split { grid-template-columns: minmax(0, 1fr); } .pd-desk { display: none; } }
@media (max-width: 640px) { .pd-kpi { padding: var(--s2) var(--s3); } .pd-kpi-v { font-size: var(--fs-head); } .pa-search, .pa-button { min-height: 44px; } }
\`;

export default function PracticeDesk() {
  const [clients, setClients] = useState<Client[] | null>(null);
  const [sessions, setSessions] = useState<Session[] | null>(null);
  const [err, setErr] = useState<unknown>(null);
  const [q, setQ] = useState("");
  const [selId, setSelId] = useState<string | null>(null);
  const [mobOpen, setMobOpen] = useState(false);
  const [logOpen, setLogOpen] = useState(false);
  const [draft, setDraft] = useState({ client: "", date: today(), followUp: "", notes: "" });

  const load = async () => {
    try {
      const [c, s] = await Promise.all([
        vault.queryRecords({ pathPrefix: "Clients/", includeFields: true, includeBody: true, limit: 50 }),
        vault.queryRecords({ pathPrefix: "Sessions/", includeFields: true, includeBody: true, limit: 50 }),
      ]);
      const list = (c as Client[]).sort((a, b) => a.path.localeCompare(b.path));
      setClients(list);
      setSessions(s as Session[]);
      setSelId((p) => p ?? list[0]?.id ?? null);
      setErr(null);
    } catch (e) { setErr(e); }
  };
  useEffect(() => { ready().then(load); }, []);

  const saveSession = async () => {
    const who = draft.client;
    if (!who) return;
    try {
      await vault.createRecord({
        path: \`Sessions/\${draft.date} \${who} \${when.path(Date.now(), true).slice(11)}\`,
        body: \`# \${who} — \${draft.date}\\n\\n\${draft.notes.trim() || "Session logged."}\\n\`,
        fields: { client: who, date: draft.date, status: "completed", followUp: draft.followUp.trim(), followUpDone: false },
      });
      toast(\`Logged session for \${who}\`);
      setLogOpen(false);
      setDraft({ client: who, date: today(), followUp: "", notes: "" });
      await load();
    } catch { toast("Couldn't save session", { error: true }); }
  };

  if (err) return <Page title="Practice Desk"><Problem error={err} onRetry={load}>Couldn't read practice notes.</Problem></Page>;
  if (!clients || !sessions) return <Page title="Practice Desk"><Loading>Opening desk…</Loading></Page>;

  const sorted = [...sessions].sort((a, b) => (b.fields?.date ?? "").localeCompare(a.fields?.date ?? ""));
  const nextUp = sessions.filter((s) => s.fields?.status === "upcoming" && (s.fields?.date ?? "") >= today())
    .sort((a, b) => (a.fields?.date ?? "").localeCompare(b.fields?.date ?? ""))[0];
  const openFu = sorted.filter((s) => s.fields?.followUp && !s.fields?.followUpDone);
  const shown = clients.filter((c) => !q.trim() || \`\${c.path} \${c.fields?.focus ?? ""}\`.toLowerCase().includes(q.toLowerCase()));
  const sel = clients.find((c) => c.id === selId) ?? clients[0] ?? null;
  const selName = sel ? titleOf(sel.path, "Clients/") : "";
  const selSessions = sorted.filter((s) => (s.fields?.client ?? "").toLowerCase() === selName.toLowerCase());
  const dossier = sel ? (
    <>
      <div><span className="pd-name">{selName}</span><span className="pd-sub">{sel.fields?.focus}</span></div>
      {selSessions.slice(0, 3).map((s) => (
        <article key={s.id} className="pd-note">
          <span className="pd-kpi-l">{s.fields?.date ? when.date(s.fields.date) : ""}</span>
          <p>{(s.body ?? "").replace(/^#\\s+[^\\n]+\\n+/, "").trim()}</p>
        </article>
      ))}
      {sel.body && <Note body={sel.body.replace(/^#\\s+[^\\n]+\\n+/, "")} path={sel.path} />}
    </>
  ) : null;

  return (
    <Page title="Practice Desk" kicker={when.date(new Date())} wide onRefresh={load} aside={<Button kind="primary" onClick={() => { setDraft((d) => ({ ...d, client: selName })); setLogOpen(true); }}>Log session</Button>}>
      <style>{CSS}</style>
      <div className="pd-wrap">
        <div className="pd-kpis">
          <div className="pd-kpi"><span className="pd-kpi-l">Active clients</span><span className="pd-kpi-v">{clients.filter((c) => (c.fields?.status ?? "active") === "active").length}</span></div>
          <div className="pd-kpi"><span className="pd-kpi-l">Sessions</span><span className="pd-kpi-v">{sessions.length}</span></div>
          <div className="pd-kpi"><span className="pd-kpi-l">Open follow-ups</span><span className="pd-kpi-v">{openFu.length}</span></div>
        </div>
        {nextUp && (
          <section className="pd-spot" aria-label="Next session">
            <div>
              <span className="pd-kpi-l">Up next · {nextUp.fields?.date ? when.day(nextUp.fields.date) : "Scheduled"}</span>
              <span className="pd-name">{nextUp.fields?.client}</span>
              <span className="pd-sub">{nextUp.fields?.followUp || "Review previous session notes"}</span>
            </div>
            <Button kind="primary" small onClick={() => { setDraft((d) => ({ ...d, client: nextUp.fields?.client || selName })); setLogOpen(true); }}>Prep &amp; log</Button>
          </section>
        )}
        <div className="pd-split">
          <div className="pd-rail">
            <Search label="Filter clients" placeholder="Search clients…" live={150} value={q} onChange={setQ} onSearch={setQ} />
            {shown.length === 0 ? <Empty>No matching clients.</Empty> : shown.map((c) => {
              const name = titleOf(c.path, "Clients/");
              const on = sel?.id === c.id;
              return (
                <div key={c.id} role="button" tabIndex={0} aria-current={on ? "true" : undefined} className={\`pd-row\${on ? " pd-row-on" : ""}\`}
                  onClick={() => { setSelId(c.id); if (window.innerWidth <= 860) setMobOpen(true); }}
                  onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); setSelId(c.id); if (window.innerWidth <= 860) setMobOpen(true); } }}>
                  <span className="pd-av">{initials(name)}</span>
                  <div><span className="pd-name">{name}</span><span className="pd-sub">{c.fields?.focus ?? "Coaching"}</span></div>
                  <Tag>{c.fields?.status ?? "active"}</Tag>
                </div>
              );
            })}
          </div>
          <section className="pd-pane pd-desk" aria-label="Client dossier">{dossier ?? <Empty>Select a client.</Empty>}</section>
        </div>
      </div>
      <Drawer open={mobOpen && !!sel} onClose={() => setMobOpen(false)} title={selName}><div className="pd-wrap">{dossier}</div></Drawer>
      <Drawer open={logOpen} onClose={() => setLogOpen(false)} title="Log session">
        <Fields label="Session" onSave={(k, v) => setDraft((d) => ({ ...d, [k]: v }))} fields={[
          { name: "client", label: "Client", kind: "choice", choices: clients.map((c) => titleOf(c.path, "Clients/")), value: draft.client },
          { name: "date", label: "Date", kind: "date", value: draft.date },
          { name: "followUp", label: "Follow-up", kind: "text", value: draft.followUp },
        ]} />
        <Write label="Notes" labelled value={draft.notes} onChange={(notes) => setDraft((d) => ({ ...d, notes }))} onSend={saveSession} send="Save session" />
      </Drawer>
    </Page>
  );
}
`;

/** Rhythm Grid: Daylight-proof inline SVG progress ring, flat `doneDays: string[]` persistence, 7-day cadence grid,
 *  `<Page aside>` drawer creation, and 2-column desktop reflection composer. */
export const RHYTHM_GRID_EXAMPLE_CODE = `import { useEffect, useState } from "react";
import { Button, Choice, Drawer, Empty, Field, Loading, Page, Problem, ready, toast, vault, when, Write } from "parachute";

type Habit = { id: string; path: string; updatedAt: string | null; fields?: { doneDays?: string[]; cue?: string } };
const DAY_MS = 86_400_000;
const todayKey = () => when.stamp(Date.now()).slice(0, 10);
const last7 = () => Array.from({ length: 7 }, (_, i) => {
  // from today's noon, so a daylight-saving hour never lands two columns on one date
  const key = when.stamp((when.parse(todayKey())?.getTime() ?? Date.now()) + DAY_MS / 2 - (6 - i) * DAY_MS).slice(0, 10);
  return { key, short: i === 6 ? "Now" : when.date(key).slice(0, 2) };
});

function Ring({ done, total }: { done: number; total: number }) {
  const r = 26, c = 2 * Math.PI * r, dash = total > 0 ? c * Math.min(1, done / total) : 0;
  return (
    <svg width="68" height="68" viewBox="0 0 68 68" role="img" aria-label={\`\${done} of \${total} complete today\`}>
      <circle cx="34" cy="34" r={r} fill="none" stroke="var(--line)" strokeWidth="2" />
      <circle cx="34" cy="34" r={r} fill="none" stroke="var(--accent-solid)" strokeWidth="6" strokeLinecap="round" strokeDasharray={\`\${dash} \${c}\`} transform="rotate(-90 34 34)" />
      <text x="34" y="38" textAnchor="middle" fill="var(--ink)" fontFamily="var(--display)" fontWeight="600" fontSize="var(--fs-lead)">{done}/{total}</text>
    </svg>
  );
}

const CSS = \`
.rg-wrap { display: grid; gap: var(--s4); }
.rg-hero { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--s4); padding: var(--s4); background: var(--surface); border: var(--border-w) solid var(--card-border); border-radius: var(--radius-card); box-shadow: var(--shadow-card); }
.rg-hero-l { display: flex; align-items: center; gap: var(--s4); }
.rg-h2 { margin: 0; font: 600 var(--fs-head)/1.2 var(--display); color: var(--ink); }
.rg-sub { margin: var(--s1) 0 0; font: 400 var(--fs-small)/1.35 var(--sans); color: var(--ink-muted); }
.rg-cols { display: grid; grid-template-columns: minmax(0, 1.35fr) minmax(260px, 1fr); gap: var(--s5); align-items: start; }
.rg-card { display: grid; gap: var(--s2); padding: var(--s4); background: var(--surface); border: var(--border-w) solid var(--card-border); border-radius: var(--radius-card); box-shadow: var(--shadow-card); }
.rg-hdr { display: flex; justify-content: space-between; padding-bottom: var(--s2); border-bottom: var(--divider-w) solid var(--line); font: 600 var(--fs-label)/1.2 var(--sans); color: var(--ink-muted); }
.rg-days { display: grid; grid-template-columns: repeat(7, 20px); gap: var(--s1); padding-right: var(--s2); text-align: center; }
.rg-row { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; gap: var(--s3); min-height: 48px; padding: var(--s2); border-radius: var(--radius-control); cursor: pointer; }
.rg-dot { width: 18px; height: 18px; border-radius: var(--radius-control); border: var(--border-w) solid var(--line-strong); background: var(--fill); display: inline-grid; place-items: center; }
.rg-dot-on { background: var(--accent-solid); border-color: var(--accent-solid); }
.rg-dot-in { width: 6px; height: 6px; border-radius: var(--radius-pill); background: var(--on-accent); }
@media (max-width: 860px) { .rg-cols { grid-template-columns: minmax(0, 1fr); } }
@media (max-width: 640px) { .rg-hdr .rg-days, .rg-days > :not(:last-child) { display: none; } .rg-days { grid-template-columns: 20px; padding-right: 0; } .pa-button, .pa-seg > button { min-height: 44px; } }
\`;

export default function RhythmGrid() {
  const [habits, setHabits] = useState<Habit[] | null>(null);
  const [err, setErr] = useState<unknown>(null);
  const [energy, setEnergy] = useState<"low" | "steady" | "bright">("steady");
  const [note, setNote] = useState("");
  const [addOpen, setAddOpen] = useState(false);
  const days = last7();
  const today = todayKey();

  const load = () => vault.queryRecords({ pathPrefix: "Habits/", includeFields: true, limit: 50 }).then((r) => { setHabits(r as Habit[]); setErr(null); }, setErr);
  useEffect(() => { ready().then(load); }, []);

  const toggle = async (h: Habit) => {
    if (!h.updatedAt) return;
    const prev = Array.isArray(h.fields?.doneDays) ? h.fields.doneDays : [];
    const on = !prev.includes(today);
    // a field's list holds 100 at most: keep the last 60 days
    const doneDays = on ? [...prev, today].slice(-60) : prev.filter((d) => d !== today);
    try {
      const saved: Habit = await vault.updateRecord(h.id, { if_updated_at: h.updatedAt, fields: { doneDays } });
      setHabits((all) => all?.map((x) => (x.id === saved.id ? saved : x)) ?? all);
      toast(on ? "Checked off" : "Unchecked");
    } catch { toast("Couldn't update habit: pull to refresh", { error: true }); }
  };

  const add = async (name: string) => {
    if (!name.trim()) return;
    try {
      await vault.createRecord({ path: \`Habits/\${name.trim()}\`, body: \`# \${name.trim()}\\n\`, fields: { doneDays: [], cue: "Daily rhythm" } });
      toast(\`Added \${name.trim()}\`);
      setAddOpen(false);
      await load();
    } catch { toast("Couldn't add habit", { error: true }); }
  };

  const keepNote = async () => {
    if (!note.trim()) return;
    try {
      await vault.createRecord({ path: \`Checkins/\${today} \${when.path(Date.now(), true).slice(11)}\`, body: \`# Reflection\\n\\n\${note.trim()}\\n\`, fields: { date: today, energy } });
      setNote("");
      toast("Reflection kept");
    } catch { toast("Couldn't save reflection", { error: true }); }
  };

  if (err) return <Page title="Rhythm Grid"><Problem error={err} onRetry={load}>Couldn't read habits.</Problem></Page>;
  if (!habits) return <Page title="Rhythm Grid"><Loading>Loading rhythm…</Loading></Page>;

  const done = habits.filter((h) => (h.fields?.doneDays ?? []).includes(today)).length;
  return (
    <Page title="Rhythm Grid" kicker={when.date(new Date())} wide onRefresh={load} aside={<Button kind="primary" onClick={() => setAddOpen(true)}>Add habit</Button>}>
      <style>{CSS}</style>
      <div className="rg-wrap">
        <section className="rg-hero">
          <div className="rg-hero-l"><Ring done={done} total={habits.length} /><div><h2 className="rg-h2">{done} of {habits.length} done today</h2><p className="rg-sub">Tap any row to toggle today.</p></div></div>
        </section>
        <div className="rg-cols">
          <section className="rg-card" aria-label="Habits">
            <div className="rg-hdr"><span>HABITS</span><div className="rg-days">{days.map((d) => <span key={d.key}>{d.short}</span>)}</div></div>
            {habits.length === 0 ? <Empty>Add your first habit above.</Empty> : habits.map((h) => {
              const set = new Set(h.fields?.doneDays ?? []);
              return (
                <div key={h.id} role="button" tabIndex={0} aria-pressed={set.has(today)} className="rg-row"
                  onClick={() => toggle(h)} onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); toggle(h); } }}>
                  <div><div>{h.path.replace("Habits/", "")}</div><div className="rg-sub">{h.fields?.cue ?? ""}</div></div>
                  <div className="rg-days">{days.map((d) => <span key={d.key} className={\`rg-dot\${set.has(d.key) ? " rg-dot-on" : ""}\`}>{set.has(d.key) && <span className="rg-dot-in" />}</span>)}</div>
                </div>
              );
            })}
          </section>
          <section className="rg-card" aria-label="Check-in">
            <h2 className="rg-h2">Quick check-in</h2>
            <Choice label="Energy" value={energy} onChange={setEnergy} options={[{ value: "low", label: "Low" }, { value: "steady", label: "Steady" }, { value: "bright", label: "Bright" }]} />
            <Write label="Reflection" labelled placeholder="One sentence from today…" value={note} onChange={setNote} onSend={keepNote} send="Keep" />
          </section>
        </div>
      </div>
      <Drawer open={addOpen} onClose={() => setAddOpen(false)} title="Add habit"><Field label="Habit name" placeholder="e.g. Morning walk" action="Add" onAction={add} /></Drawer>
    </Page>
  );
}
`;

export const PRACTICE_DESK_EXAMPLE = {
  path: "Parachute/Applets/Practice Desk",
  extension: "tsx",
  types: ["parachute/applet"],
  fields: {
    contract: 2,
    slug: "practice-desk",
    name: "Practice Desk",
    glyph: "✦",
    note: "clients, upcoming session prep, and quick session logging",
    access: [
      {
        vault: "here",
        allow: [
          { path: "Clients/", verbs: ["read"] },
          { path: "Sessions/", verbs: ["read", "create"] },
        ],
      },
    ],
    opens: [
      { type: "client", path: "Clients/" },
      { type: "session", path: "Sessions/" },
    ],
    needs: 12,
  },
  body: PRACTICE_DESK_EXAMPLE_CODE,
} as const;

export const RHYTHM_GRID_EXAMPLE = {
  path: "Parachute/Applets/Rhythm Grid",
  extension: "tsx",
  types: ["parachute/applet"],
  fields: {
    contract: 2,
    slug: "rhythm-grid",
    name: "Rhythm Grid",
    glyph: "☼",
    note: "daily habits with a 7-day cadence strip and quick reflection",
    access: [
      {
        vault: "here",
        allow: [
          { path: "Habits/", verbs: ["read", "create", "update"] },
          { path: "Checkins/", verbs: ["read", "create"] },
        ],
      },
    ],
    opens: [
      { type: "habit", path: "Habits/" },
      { type: "checkin", path: "Checkins/" },
    ],
    needs: 12,
  },
  body: RHYTHM_GRID_EXAMPLE_CODE,
} as const;

/** The examples an AI is handed, in order: what each shows, its record, its code. */
export const APPLET_EXAMPLES_LIST = [
  {
    title: "Client practice desk (KPI strip, spotlight & split-pane)",
    shows: "`<Page wide>` with focal `<Button kind=\"primary\">` in `aside`, a compact 3-up KPI strip with `tabular-nums`, an \"Up next\" spotlight callout, a responsive desktop master-detail split-pane collapsing to a phone `<Drawer>`, Literata serif session excerpts, Daylight-safe token styling, and flat-field `vault.createRecord`.",
    record: PRACTICE_DESK_EXAMPLE,
    code: PRACTICE_DESK_EXAMPLE_CODE,
  },
  {
    title: "Daily rhythm (SVG progress ring, 7-day cadence grid & check-in)",
    shows: "a Daylight-proof inline SVG progress ring (`strokeWidth=\"2\"` track vs `strokeWidth=\"6\"` active arc), flat `doneDays: string[]` persistence respecting `fieldsOf()`, a 7-day habit cadence grid using `when.stamp().slice(0, 10)` and `when.date().slice(0, 2)`, `<Page aside>` drawer creation, and a 2-column desktop reflection composer (`Choice` + `Write`).",
    record: RHYTHM_GRID_EXAMPLE,
    code: RHYTHM_GRID_EXAMPLE_CODE,
  },
  {
    title: "A minimal task list (bare-minimum shape)",
    shows: "the bare-minimum kit shape when someone explicitly asks for a plain single-column list: read, a line to add, a row that ticks. `Page`, `Field`, `List`, `Empty`, `Loading`, `Problem`, `toast`, `when`.",
    record: APPLET_EXAMPLE,
    code: APPLET_EXAMPLE_CODE,
  },
] as const;

/** The three worked examples as one page, without its heading. */
export function appletExamples(links: Pick<AppletLinks, "parts">): string {
  const one = (e: (typeof APPLET_EXAMPLES_LIST)[number], i: number) => `## ${i + 1}. ${e.title}

It shows ${e.shows}

\`\`\`json
create-record ${JSON.stringify({ ...e.record, body: "<the code below, as one string>" }, null, 2)}
\`\`\`

\`\`\`tsx
${e.code}\`\`\`
`;
  return `Three whole applets, each a record the Parachute app runs as written. Copy the nearest one and change it: the
folder, the fields (use the vault's own: \`list-types\`), the words. Every part they use, and the rest: ${links.parts}.

${APPLET_EXAMPLES_LIST.map(one).join("\n")}`;
}

/** How to change the person's Parachute look (`build/change-the-look`), accurate to schema-34+ `parachute/theme`. */
export const CHANGE_THE_LOOK_RECIPE = `Parachute's look is **one record** in the person's home vault: \`Parachute/Theme\`, of type \`parachute/theme\`. Updating
it restyles the Parachute app and every open applet live, with no Allow card (a theme is data, not code).

## Read first, then write in its current shape

1. Read the record first: \`query-records { type: "parachute/theme", include_fields: true }\` (or \`{ id: "Parachute/Theme" }\`).
   Check the exact schema with \`list-types { name: "parachute/theme" }\`.
2. Write in the current schema-34+ shape: every key sits directly at the top level of \`fields\` (not nested inside
   \`fields.theme\`). If \`Parachute/Theme\` already exists, change only what was asked with \`update-record\` and
   \`if_updated_at\`; if none exists yet, create it with \`create-record\`.

\`\`\`json
create-record {
  "path": "Parachute/Theme",
  "types": ["parachute/theme"],
  "fields": {
    "look": "ink",
    "scheme": "dark",
    "accent": "#2f5470",
    "corners": "round",
    "density": "roomy",
    "motion": "flowing",
    "fonts": { "sans": "Space Grotesk" }
  },
  "body": "Deep navy dark look."
}
\`\`\`

## Keys in \`fields\`

| Key | Values |
|---|---|
| \`look\` | \`"paper"\` or \`"ink"\`, the two base looks |
| \`scheme\` | \`"system"\`, \`"light"\`, or \`"dark"\` |
| \`accent\` | a preset (\`terracotta\`, \`slate\`, \`sage\`, \`plum\`, \`ochre\`, \`graphite\`) or a hex colour (\`"#2f5470"\`) |
| \`corners\` | \`"sharp"\`, \`"soft"\`, or \`"round"\` |
| \`density\` | \`"compact"\`, \`"regular"\` (the default) or \`"roomy"\` |
| \`motion\` | \`"flowing"\` or \`"still"\` |
| \`daylight\` | \`true\` or \`false\` (high-contrast monochrome mode for e-ink and bright sun; drops colour overrides) |
| \`fonts\` | \`{ serif?, sans?, mono?, display? }\` — family names the device has, or the app's own Fraunces, Literata and Instrument Sans. Never \`url()\` or \`var()\`; a theme fetches no external fonts. |
| \`colors\` / \`dark\` | optional light (\`colors\`) and dark (\`dark\`) colour overrides for \`bg\`, \`surface\`, \`text\`, \`muted\`, \`line\`, \`accent\`, \`danger\`. Keep readable contrast (at least WCAG AA) between text/muted and bg/surface. |

Do **not** write a \`tokens\` map: it is a v1 key kept only for old themes, and the app reads nothing from it but a corner
and a primary-colour hint.

## Per-setup look (\`parachute/setup\`)

To give one setup (e.g. a Work or Mission Control setup) its own look without changing the rest of Parachute, set top-level
\`theme\` on that \`parachute/setup\` record (at \`Parachute/Setups/<slug>\`, older \`Parachute/Bundles/<slug>\`). It takes the
exact same keys above and overlays the personal theme whenever that setup is active. Read the setup first
(\`query-records { type: "parachute/setup", include_fields: true }\`) and update \`fields: { theme: { ... } }\` with
\`if_updated_at\`.

## One applet or different screens

- A bespoke style for **one applet alone**: \`docs {topic: "${BUILD_TOPICS.applet}"}\` ("Your own style").
- Different **screens and navigation** (vault list, note view, Open with): a custom frame (\`Parachute/Frame\`), not a theme.
`;

/** How to build a standalone OAuth website on a person's vault (`build/a-website`). */
export const WEBSITE_RECIPE = `A standalone website is an independent web app (React, plain HTML/JS, any static host or custom domain) that signs into
a person's Parachute hub via **OAuth 2.1 with PKCE and dynamic client registration (DCR)**, then reads and writes one
vault over the REST API.

Cross-origin calls are open by design: the hub's \`/oauth/*\` echoes the caller's origin, and \`/vault/<name>/api/*\`
answers with \`Access-Control-Allow-Origin: *\` and Bearer auth. No backend proxy is needed.

## Packages: what is published today

- **\`@openparachute/surface-client\`** is published on npm: it handles OAuth PKCE + DCR, token storage, and a typed
  vault REST client. Use it in any Vite, React, Next, or bundled web project.
- **Plain \`fetch\` + OAuth PKCE** works everywhere with zero dependencies — use it in plain HTML/JS or any builder where
  you don't want to install packages.
- There is no published package that turns an applet into a website: an applet's \`"parachute"\` imports exist only
  inside the Parachute app. A website uses one of the two ways below.

## Option 1: with \`@openparachute/surface-client\`

\`\`\`tsx
import { useEffect, useState } from "react";
import { createVaultSurface } from "@openparachute/surface-client";

const hubUrl = "https://your-hub.example"; // or from vault-info coordinates / a link form
const vaultName = "default";

const surface = createVaultSurface({
  clientName: "My Parachute Site",
  hubUrl,
  vaultName,
  scope: \`vault:\${vaultName}:read vault:\${vaultName}:write\`,
  bootstrap: "dcr", // redirectUri defaults to \`\${location.origin}/oauth/callback\`
});

export default function App() {
  const [signedIn, setSignedIn] = useState(false);
  const [records, setRecords] = useState<unknown[] | null>(null);

  useEffect(() => {
    (async () => {
      const q = new URLSearchParams(location.search);
      if (q.get("code") && q.get("state")) await surface.handleCallback(); // it also clears the URL
      const client = surface.getClient(); // a new client each call: not in the render body
      if (!client) return;
      setSignedIn(true);
      setRecords(await client.queryNotes({ limit: 50 }));
    })();
  }, []);

  if (!signedIn) return <button onClick={() => surface.login()}>Connect Parachute</button>;
  return <pre>{JSON.stringify(records, null, 2)}</pre>;
}
\`\`\`

## Option 2: plain \`fetch\` + OAuth 2.1 PKCE (no packages)

1. **Discover** (optional): \`GET <hubUrl>/.well-known/oauth-authorization-server\` returns \`registration_endpoint\`,
   \`authorization_endpoint\`, and \`token_endpoint\`.
2. **Register once (DCR):** \`POST <hubUrl>/oauth/register\` with JSON:
   \`\`\`json
   {
     "client_name": "My Parachute Site",
     "redirect_uris": ["https://my-site.example/oauth/callback"],
     "grant_types": ["authorization_code", "refresh_token"],
     "response_types": ["code"],
     "token_endpoint_auth_method": "none"
   }
   \`\`\`
   Save the returned \`client_id\`. A new client starts as **pending**: the visitor signs into their hub on the
   authorize screen and approves it there, once, with the scopes it asks for.
3. **Authorize (PKCE S256):** generate a random \`code_verifier\` (43–128 URL-safe chars), \`state\`, and
   \`code_challenge = base64url(SHA-256(code_verifier))\`. Store \`code_verifier\` and \`state\` in \`sessionStorage\`, then
   redirect to:
   \`<hubUrl>/oauth/authorize?response_type=code&client_id=<id>&redirect_uri=<site>/oauth/callback&scope=vault:<name>:read%20vault:<name>:write&state=<state>&code_challenge=<challenge>&code_challenge_method=S256\`
4. **Exchange the code on \`/oauth/callback\`:** verify \`state\`, then \`POST <hubUrl>/oauth/token\`
   (\`Content-Type: application/x-www-form-urlencoded\`) with \`grant_type=authorization_code\`, \`code\`, \`client_id\`,
   \`redirect_uri\`, and \`code_verifier\`. You receive \`{ access_token, refresh_token, expires_in }\`.
5. **Call the vault REST API** with \`Authorization: Bearer <access_token>\`:
   - List/query: \`GET <hubUrl>/vault/<vaultName>/api/records?type=task&limit=50\` (or \`?path_prefix=Tasks/\`)
   - Read one: \`GET <hubUrl>/vault/<vaultName>/api/records/<id>\`
   - Create: \`POST <hubUrl>/vault/<vaultName>/api/records\` with JSON \`{ path, types, fields, body }\`
   - Update: \`PATCH <hubUrl>/vault/<vaultName>/api/records/<id>\` with JSON \`{ fields, body, if_updated_at }\`;
     \`if_updated_at\` is the record's \`updatedAt\` as you read it, and an update without it is refused
   - A list answers with a plain array of records (\`limit\` defaults to 50)

## Hosting, scopes, and limits

- **SPA fallback:** configure your static host (Cloudflare Pages, Netlify, Vercel, GitHub Pages, local Vite) to serve
  \`index.html\` for \`/oauth/callback\` so the redirect lands in your app.
- **Coordinates:** \`vault-info\` gives the REST base (\`<hub origin>/vault/<name>/api\`) when the hub knows its public
  address; otherwise ask for the hub address and vault name in a small form, so any visitor can connect their own.
- **Scopes:** \`vault:<name>:read\` (read-only) or \`vault:<name>:read vault:<name>:write\`. A website's token covers the
  **whole named vault** (not per-folder like an applet), and no other vault or service.
`;
