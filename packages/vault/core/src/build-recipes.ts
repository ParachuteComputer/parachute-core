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
  looks: "build/theme-and-looks",
  frame: "build/change-your-frame",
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
  /** the eight whole screens to start from (in the catalogue); left out: the catalogue, under "Screens" */
  screens?: string;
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
 * Make it look like Parachute (T-476; craft T-685; composition-first Kit v2.5, T-1256): the short form of the app
 * guide's "Make it look like Parachute" and "What to leave out" (ParachuteComputer/parachute docs/WRITE-AN-APPLET.md).
 * The parts carry the look, Light, Dark and Daylight; a layout of the applet's own uses the kit's layout classes and
 * type roles, and the theme's tokens for anything else.
 */
export function appletLook(links: AppletLinks): string {
  return `## Make it look like Parachute

An applet looks like the rest of Parachute with no CSS of its own, and it may have a layout of its own as well. Three
steps, in this order:

1. **Draw it with the parts.** \`Page\` is the screen: its title, its width, a column that scrolls (\`wide\` for a board
   or two columns). \`Section\` names a group and \`Lead\` says the one thing the screen is about. \`List\` holds rows,
   \`Card\` a block that stands apart, \`Field\`, \`Search\` and \`Write\` take words, \`Button\` acts (one \`primary\` on a
   screen), \`Tabs\` switch places, \`Table\` and \`Fields\` show records, \`Facts\` reads them, \`Spark\`, \`Bars\`, \`Ring\`
   and \`Trend\` chart them, \`Empty\`, \`Loading\` and \`Problem\` say what state it is in, \`Callout\` says what to know or
   do, \`Drawer\` holds a detail or a short form, and \`toast\` says what an action did. Each follows the person's theme,
   light and dark, Daylight, on a phone and a computer. Every part, with when to use it and the code that draws it:
   ${links.parts}.
2. **Plain HTML is drawn too**, for text in TSX (a heading, a paragraph). What a part draws (a button, an input, a
   list, a link) is the part.
3. **Your own layout is welcome** (a week of days, a hero with a picture beside a list), the safe way:
   - **One root class** on the screen (\`<Page className="habits">\`), and every rule of yours starts with it
     (\`.habits .week\`), so your names never meet the kit's.
   - **Layout with the kit's classes first** (\`pa-stack\`, \`pa-cluster\`, \`pa-aside\`, \`pa-cols\`, \`pa-grid\`,
     \`pa-actions\`), then grid and flex of your own.
   - **Text with the type roles**, never a \`font:\` of your own: \`pa-t-display\`, \`pa-t-title\`, \`pa-t-head\`,
     \`pa-t-lead\`, \`pa-t-body\`, \`pa-t-small\`, \`pa-t-label\`, and \`pa-t-num\` for figures that line up.
   - **Colour, space, corners and depth from tokens**, never fixed values: \`var(--ink)\`, \`var(--ink-muted)\`,
     \`var(--line)\`, \`var(--accent)\`, \`var(--accent-fill)\`, \`var(--surface)\`, \`var(--fill)\`; \`var(--s1)\` …
     \`var(--s6)\`, \`var(--pad)\`, \`var(--gap)\`; \`var(--border-w)\`; \`var(--radius-card)\`, \`var(--radius-control)\`;
     \`var(--shadow-card)\`. A fixed colour or size breaks in dark and in Daylight.

\`\`\`css
.habits .week { display: grid; grid-template-columns: repeat(7, minmax(0, 1fr)); gap: var(--s2); }
.habits .day { padding: var(--s2); border: var(--border-w) solid var(--line); border-radius: var(--radius-control); }
.habits .day[data-done] { background: var(--accent-fill); color: var(--accent-text); }
\`\`\`

### Parts for common asks

| They ask for | Build it with |
|---|---|
| a dashboard, big numbers | a \`Lead\` for the one that matters (with a \`Ring\` as its \`media\`), a \`StatGrid\` for three or four, a chart in a \`Section\` |
| a chart, a trend | \`Spark\` (a line in a row), \`Bars\` (amounts against each other or a limit), \`Ring\` (how far along), \`Trend\` (lines over time). Each says its finding in words (\`label\`) |
| a status tag, a coloured label, a pill | \`<Tag tone="warning">Late</Tag>\` in a row's \`meta\` or \`aside\`, or \`under: "Late"\` across a row's foot. A tag is always a word: colour alone never carries meaning |
| a progress bar | \`<Meter value={3} of={5} label="Stretch: 3 of 5" />\`, or a \`Ring\`, with the numbers in words beside it |
| a board, kanban, columns | a \`plain\` \`Lead\` with how far along, then \`Board\` with \`onMove\` on \`<Page wide>\`; a card's \`onPress\` opens a \`Drawer\` with its \`Facts\` |
| a list and a detail, a master-detail | \`Split\`: a \`List\` beside the record open from it on a computer, one at a time on a phone |
| a record's facts | \`Facts\` to read them, \`Fields\` to change them where they stand |
| a history, a log, a journal | \`Timeline\`, under a heading a day; \`Write\` to add one |
| a calendar, a month, dates ahead | \`Month\` (a count a day, a day to pick), with an agenda \`List\` beside it in \`pa-cols\`; a run of days is \`Days\` |
| a warning, a note in the page | \`Callout\` with a \`tone\`; what went wrong with a read is \`Problem\` |
| a form; a date, number or choice to pick | \`Section\`s of \`Fields\` (\`kind\`: \`date\`, \`number\`, \`choice\`, \`yesno\`, \`text\`), \`Choice\`, \`Switch\`, one \`primary\` \`Button\`, \`Said\` for what it did. One line with its button: \`Field\`. Longer text: \`Write\` |
| a table | \`Table\` |
| tabs, filters | \`Tabs\` for places; \`ChipGroup\` to narrow a list |
| an icon | \`<Icon name="wallet" />\` from the app's set (\`IconName\`; 85 more by domain at level 25: \`wallet\`, \`footprints\`, \`utensils\`, \`plane\`, \`sun\`, \`music\`, \`user\`, \`briefcase\`, \`sofa\` …). Never emoji where an \`Icon\` exists |
| an amount, a percent, money | \`num.count\`, \`num.percent\`, \`num.money(x, "EUR")\`; a date or time is \`when\` |
| "make it pretty", dark, blue, rounded, or a brand style | The look is the person's, set once for the whole app. By default (when they didn't ask for a specific style), build on the parts and theme tokens with no hardcoded colour, font, size, corner or shadow of your own. When they ask to change the app's look (or say yes to "It follows your Parachute look; want me to change the look itself?"), read and update \`Parachute/Theme\` directly (\`docs {topic: "build/change-the-look"}\`) — it restyles the app and every applet live. When they ask for a style meant for this one applet alone, follow **Your own style** below. |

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

### What to leave out

Check the screen against this list before you hand it over. Each is a thing a made screen doesn't do:

- every block in a card, or a card inside a card (a group is a \`Section\`);
- three equal stat tiles and nothing else (say what they mean: a \`Lead\`, a chart, what needs the person);
- the page's title said again in a card under it;
- an icon on every row that means nothing, or emoji where an \`Icon\` exists;
- everything centred, or labels in capitals everywhere;
- a gradient, or a tone used as decoration (a tone is a status, with a word or an icon);
- a second \`primary\` button;
- made-up sample rows left in;
- an empty screen that says only "Nothing yet" (say what will be here, and give the action that starts it);
- a computer's width filled by one stretched phone column (\`Page\` keeps a reading measure; \`wide\` with \`pa-aside\`
  or \`pa-cols\` for more);
- a fixed colour, size or font anywhere: it must read in light, in dark and in Daylight's black and white;
- \`<button>\`, \`<input>\`, \`<select>\`, \`<textarea>\`, \`<ul>\`, \`<ol>\`, \`<a>\`, \`<h1>\`, \`<main>\`: each has a part;
- your own "Loading…" or error text (\`Loading\`, \`Problem\` and \`toast\` say those), or a date formatted by hand
  (\`getFullYear\`, \`toISOString().slice\`, \`toLocaleDateString\`, \`Intl\`: use \`when\`);
- a transition time or curve of your own that ignores still; an external font or picture URL; an \`<img>\` without
  \`width\` and \`height\`.

And keep what a person expects: one title, with the content starting at the top (no empty hero, no big gaps); every
state has words (\`Loading\`, \`Empty\` with what to do, \`Problem\` with Try again, a \`toast\` after an action); it works
at 390 px (a phone) and 1440 px (a computer); motion of your own asks \`still()\`.

### Older apps

Each device's app updates on its own time, so an applet meets older apps. A part above the floor (level 1) needs
\`"needs": <its level>\` in \`fields\` (a bare number), or a fallback; with it, an older app says "Update Parachute to
open …" instead of breaking. The highest level the applet uses is the one it says:

- **24:** \`Section\`, \`Lead\`, \`Callout\`, \`Facts\`, \`Spark\`, \`Bars\`, \`Ring\`, \`num\`, \`when.md\`, \`.month\`,
  \`.until\` and \`.duration\`; \`Card\`'s \`kicker\`, \`aside\`, \`footer\`, \`media\`, \`level\`, \`tone\` and \`onPress\`;
  \`Empty\`'s \`title\` and \`action\`; a List row's \`done\`; \`Meter\`'s \`tone\`, \`limit\` and \`over\`; \`Figure\`'s
  \`plain\`; \`ChipGroup\`'s \`labelled\`; \`Choice\` with five to seven; the \`pa-stack\`, \`pa-cluster\`, \`pa-aside\`,
  \`pa-cols\` and \`pa-t-*\` classes.
- **25:** \`Trend\`, \`Board\`, \`Timeline\` and \`Month\`; \`Lead\`'s \`plain\` and \`Days\`' \`tone\`; \`when.monthShort\`,
  \`.weekday\` and a bare \`when.stamp()\`; and the 85 icons by domain (\`wallet\` to \`heart-filled\`: an older app
  draws nothing for them).
- Earlier: \`Icon\`, \`StatGrid\`, \`Switch\`, \`ChipGroup\`, \`Split\` and \`Mark\` are 23; \`Attachments\` and the media
  parts 19; \`Figure\`, \`Tag\`, \`Meter\` and \`Row\` 12; \`Drawer\` 4; \`Table\` and \`Fields\` 3. Each part's level is
  beside it in ${links.parts}.
`;
}

/** The applet recipe, without its heading. `links`: where its parts catalogue and worked examples are on this channel. */
export function appletRecipe(links: AppletLinks): string {
  const screens = links.screens ?? `${links.parts}, under "Screens"`;
  return `An applet is a small screen in the Parachute app, and it is **one record** in the vault. You make it with
\`create-record\` and change it with \`update-record\`. There is no build step: the app reads the record, shows the
person a card with what it asks for, and runs it after they tap **Allow**. You can't allow it for them.

Making, changing or deleting an applet needs a connection with **admin** for the whole vault: an applet is code
that runs in the app. A write connection is refused (\`applet_needs_admin\`), a key limited to some tags with
\`builtin_class_forbidden\`; tell the person it needs admin
(\`docs {topic: "fix/needs-admin"}\`) and don't try another way round. Using an applet needs no admin.

**Vocabulary:** **theme** (tokens) → **parts** (the kit) → **components** (vault records) → **applets** (screens) →
**setups** (which applets, where: the bar and its groups); styles use **theme tokens** and **your own CSS**.

## Compose the screen

Before any code, say in one sentence what the screen is for, and make that the first thing seen. The parts make a
screen look like Parachute; these rules make it look made.

1. **One focal point.** The thing the screen is for comes first: a \`Lead\` (the one figure or state, in the display
   face), a \`StatGrid\` when three or four numbers matter equally, or the thing itself (the note, the list for today).
2. **Three levels of type, at least:** the \`Page\` title, a \`Section\` title per group, then the body. Labels are the
   fourth. If everything is one size, nothing is read first.
3. **Group by nearness, then by a \`Section\`, then by a surface.** Most things need no box. At most two surfaces deep: a
   box inside a box is almost always a \`Section\`.
4. **A number as a figure, a set of numbers as a chart.** \`Figure\` and \`StatGrid\` for one value; \`Spark\`, \`Bars\`,
   \`Ring\` or \`Trend\` when the shape says it faster than rows do. A chart says its finding in words (\`label\`).
5. **Use the width.** On a computer, put side by side what belongs together (\`Page wide\` with \`pa-aside\`, \`pa-cols\`,
   \`Split\` or \`Board\`). On a phone, one column, the action in reach.
6. **Spend the accent once or twice:** the next thing to do (one \`primary\` button) and the one figure that matters. A
   tone (\`success\`, \`warning\`, \`danger\`, \`info\`) means a status, never decoration. Marks that aren't the point
   take \`tone: "neutral"\` (\`Bars\`, \`Trend\`, \`Days\`, \`Month\`, \`Meter\`).
7. **Design the empty screen:** say what this will become and give the one action that starts it (\`Empty\` with
   \`title\` and \`action\`).

**Pick an archetype.** Most applets are one of these. Each is a whole screen built from the parts and checked against
the kit (${screens}); start from the nearest and change what is yours.

| Archetype | For | Built from |
|---|---|---|
| Dashboard | "how am I doing" | \`Lead\` with a \`Ring\`, \`StatGrid\`, \`Bars\` in a \`Section\`, a short \`List\` of what needs you |
| Tracker | habits, a log, a streak | \`Lead\` with a \`Ring\`, today's rows with \`check\` and \`done\`, \`Days\` |
| Board | stages of work | a \`plain\` \`Lead\` (an opening with no box), \`ChipGroup\`, \`Board\` with \`onMove\`, a \`Drawer\` for a card |
| Collection | recipes, books, places | \`Search\`, \`ChipGroup\`, \`Card\`s with \`onPress\` in \`pa-grid\`, \`Empty\` with an action |
| Record | one thing in full | \`Split\`, its \`Note\`, \`Facts\`, a \`Timeline\` in a \`Section\` |
| Feed | a journal, a room, notes over time | \`Write\`, a \`Timeline\` under a heading a day (\`Write dock\` on a screen of its own) |
| Planner | dates ahead | \`Callout\` for what is late, \`Month\`, an agenda \`List\`, in \`pa-cols\` |
| Form | adding or setting up | \`Section\`s, \`Field\`, \`Choice\`, \`Switch\`, one \`primary\` \`Button\`, \`Said\` |

The layout classes (\`pa-stack\`, \`pa-cluster\`, \`pa-aside\`, \`pa-cols\`, \`pa-grid\`, \`pa-actions\`, the \`pa-t-*\` type
roles) are there too, each with an example. Most of these parts are the app's level 24 or 25: give the record the
\`"needs"\` it uses (**Older apps**, below). Before you hand it over, check it against **What to leave out** (below).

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
- **Keep state in fields**, not in the body: a box the person ticks is a field (\`fields: { status: "done" }\`), so the
  vault, the note view and any AI read the same value. A field holds text (up to 10,000 characters), a number, yes/no,
  \`null\` (which removes it), a list of up to 400 texts, numbers or yes/no (a year of daily check-ins), or a list of up
  to 200 small objects of those, up to 24 keys each (\`ingredients: [{ name, qty, checked }]\`). No deeper than that: an
  object inside an object is refused (\`400\`, \`bad_params\`, naming the field). At most 50 fields, the lists of
  objects 64 KB together. An app from before Kit v2 takes only lists of up to 100 plain values.
- **Dates:** show them with \`when\` (\`when.short(t)\`, \`when.day(t)\`, \`when.date(t)\`, \`when.weekday(t)\`,
  \`when.monthShort(t)\`: 25). A day as a key (a habit's
  check-in, a day's note) is \`when.ymd()\` (\`"2026-11-17"\`, the day where the person is; \`when.ymd(t)\` another's),
  never the UTC day \`toISOString().slice(0, 10)\` gives in the evening; dates of that shape compare as text. Never
  \`getFullYear\`, \`toLocaleDateString\` or \`Intl\`.
- An applet never deletes, never changes another applet or any code record, and reaches nothing outside its folders.

## The parts (from \`"parachute"\`)

Draw the screen with these; they follow the person's theme (Light, Dark and Daylight). Don't write a raw \`<input>\` or
\`<button>\` where a part fits.

| Part | Props |
|---|---|
| \`<Page title onRefresh wide? aside?>\` | the screen. \`onRefresh\` is your load function: pull down to read again. \`wide\` for a board or columns; \`aside\` an action at the title's right |
| \`<Section title note? aside?>\` | a titled group: the second level of type (level 24) |
| \`<Lead title value? kicker? note? media? actions? plain? />\` | the screen's one focal block: its figure or state in the display face, a \`Ring\` as \`media\` (level 24); \`plain\` sets it on the page with no box (25) |
| \`<List label rows />\` | a row is \`{ key, title, meta?, aside?, under?, icon?, check?, done?, onPress? }\`: \`meta\` a line under the title, \`aside\` a word at the right, \`under\` words across its foot for what wants the person ("Overdue"), \`check: false\` an empty circle to tick and \`true\` a tick, \`done\` struck through. A row with \`onPress\` is a button |
| \`<Field label placeholder? action onAction />\` | one line to write on, with its button: \`onAction(text)\` on the button or Enter. It clears itself after |
| \`<Button kind? onClick>\` | \`kind="primary"\` for the one main action. It takes \`onClick\`, not \`onPress\` |
| \`<Empty title? action?>\`, \`<Loading>\`, \`<Problem error onRetry>\` | nothing yet (what it will become, and the action that starts it), reading, and what went wrong with Try again |
| \`<Card title onPress?>\`, \`<Tabs label tabs current onChange />\`, \`<Drawer open onClose title>\` | a block apart; places to switch between; a panel from the foot for a detail or a short form |
| \`<StatGrid items />\`, \`<Figure label value />\`, \`<Facts items />\` | three or four figures in a strip (23); one figure (12); a record's facts to read (24) |
| \`<Spark values label />\`, \`<Bars items label format? />\`, \`<Ring value of label />\`, \`<Trend series label format? formatX? />\` | a line in a row, amounts, how far along (24); lines over time (25). \`label\` says the finding in words; \`format\` writes each figure, \`formatX\` each x under a \`Trend\`; a bar or line that isn't the point takes \`tone: "neutral"\` |
| \`<Split list detail open />\`, \`<Board label columns onMove? />\`, \`<Timeline label items />\`, \`<Month month … />\` | a list and the record open from it (23); stages as columns, what happened day by day, a month to walk and pick from (25) |
| \`<Callout tone? title?>\`, \`<Tag tone?>\`, \`<Meter value of label />\` | a note in the flow (24); a status as a word; how far along |
| \`toast(text, { error? })\` | a short word after an action |
| \`when.short(t)\`, \`when.day(t)\`, \`when.ymd()\`; \`num.count(x)\`, \`num.money(x, "EUR")\` | every date and time; every number and amount (\`num\`: 24). Never format one yourself |

These are the ones most applets need. Every part and call (\`Fields\`, \`Table\`, \`Days\`, \`Search\`, \`Write\`, \`Note\`,
\`Choice\`, \`Switch\`, \`ChipGroup\`, \`Icon\`, \`Attachments\`, \`useSettings\` and the rest), with its props, its level and
an example, the layout classes, and the eight screens: ${links.parts}. A part or prop that isn't there doesn't exist;
don't guess.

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

- Every part, with when to use it, its props and an example, and eight whole screens: ${links.parts}. Three whole
  applets (a client practice desk on \`Split\`, \`Facts\` and a \`Timeline\`; a habit tracker with a \`Lead\`, a \`Ring\`
  and \`Days\`; a minimal task list): ${links.examples}.
- \`opens: [{ "type": "task", "path": "Tasks/" }]\`: records the applet adds in that folder get that type, and
  one tapped elsewhere in the app opens in this applet. The card says both.
- Asks of the app (\`app\`: \`open\`, \`links\`, \`save\`, \`attach\`, \`storage\`), several screens, search,
  voice notes, saved state, offline folders and every part of the kit are in the app's own guide
  ([WRITE-AN-APPLET.md](https://github.com/ParachuteComputer/parachute/blob/next/docs/WRITE-AN-APPLET.md)) and parts
  reference ([PARTS.md](https://github.com/ParachuteComputer/parachute/blob/next/docs/PARTS.md)).
`;
}

/** The recipe as the \`docs\` tool serves it: its companions are docs topics. */
export const DOCS_APPLET_LINKS: AppletLinks = {
  parts: `\`docs {topic: "${BUILD_TOPICS.parts}"}\``,
  examples: `\`docs {topic: "${BUILD_TOPICS.examples}"}\``,
  screens: `\`docs {topic: "${BUILD_TOPICS.parts}#screens"}\``,
};
/** The applet recipe as the \`docs\` tool serves it. */
export const APPLET_RECIPE = appletRecipe(DOCS_APPLET_LINKS);

// ---------------------------------------------------------------------------------------------------------------------
// Three worked examples (T-476; T-685; rebuilt on Kit v2.5 for T-1256): whole applets to copy from, two of them the
// app's own archetypes (docs/SCREENS.md: Record and Tracker) with a vault behind them, and the minimal Tasks shape. Each
// is checked by the app's own checker with no finding and nothing from its leave-out list
// (`npx vite-node scripts/check-applet.ts … --strict --craft` in ParachuteComputer/parachute) and type-checks against
// its applets/parachute.d.ts; the contract suite writes each through the door with no warning.
// ---------------------------------------------------------------------------------------------------------------------

/** Practice Desk, the Record archetype: a `StatGrid` of the practice, a `Split` of clients and the one open (its
 *  `Facts`, its note and a `Timeline` of its sessions), one primary action opening a `Drawer`. Level 25. */
export const PRACTICE_DESK_EXAMPLE_CODE = `import { useEffect, useState } from "react";
import { Button, Drawer, Empty, Facts, Fields, List, Loading, Note, Page, Problem, ready, Section, Split, StatGrid, Timeline, toast, vault, when, Write } from "parachute";

type Client = { id: string; path: string; updatedAt: string | null; body?: string; fields?: { status?: string; focus?: string } };
type Session = { id: string; path: string; updatedAt: string | null; body?: string; fields?: { client?: string; date?: string; status?: string; followUp?: string; followUpDone?: boolean } };

const nameOf = (path: string) => path.replace("Clients/", "");
// a session names its client as written: "alice" is Alice's
const same = (a: unknown, b: string) => typeof a === "string" && a.toLowerCase() === b.toLowerCase();
const wordsOf = (body?: string) => (body ?? "").replace(/^#\\s+[^\\n]+\\n+/, "").trim();

export default function PracticeDesk() {
  const [clients, setClients] = useState<Client[] | null>(null);
  const [sessions, setSessions] = useState<Session[]>([]);
  const [error, setError] = useState<unknown>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [logging, setLogging] = useState(false);
  const [draft, setDraft] = useState({ client: "", date: when.ymd(), followUp: "", notes: "" });

  const load = async () => {
    try {
      const [c, s] = await Promise.all([
        vault.queryRecords({ pathPrefix: "Clients/", includeFields: true, includeBody: true, limit: 50 }),
        vault.queryRecords({ pathPrefix: "Sessions/", includeFields: true, includeBody: true, limit: 50 }),
      ]);
      setClients((c as Client[]).sort((a, b) => a.path.localeCompare(b.path)));
      setSessions(s as Session[]);
      setError(null);
    } catch (e) { setError(e); }
  };
  useEffect(() => { ready().then(load); }, []);

  const logFor = (client: string) => { setDraft({ client, date: when.ymd(), followUp: "", notes: "" }); setLogging(true); };
  const save = async () => {
    if (!draft.client) { toast("Pick the client first", { error: true }); return; }
    try {
      await vault.createRecord({
        path: \`Sessions/\${draft.date} \${draft.client} \${when.path(Date.now(), true).slice(11)}\`,
        body: \`# \${draft.client}, \${draft.date}\\n\\n\${draft.notes.trim() || "Session logged."}\\n\`,
        fields: { client: draft.client, date: draft.date, status: "done", followUp: draft.followUp.trim(), followUpDone: false },
      });
      toast(\`Logged a session with \${draft.client}\`);
      setLogging(false);
      await load();
    } catch { toast("Couldn't save the session", { error: true }); }
  };

  if (error) return <Page title="Practice Desk"><Problem error={error} onRetry={load}>Couldn't read your clients.</Problem></Page>;
  if (!clients) return <Page title="Practice Desk"><Loading /></Page>;

  const today = when.ymd();
  const newest = [...sessions].sort((a, b) => (b.fields?.date ?? "").localeCompare(a.fields?.date ?? ""));
  const upcoming = newest.filter((s) => s.fields?.status === "upcoming" && (s.fields?.date ?? "") >= today).reverse();
  const followUps = newest.filter((s) => s.fields?.followUp && !s.fields?.followUpDone);
  const client = clients.find((c) => c.id === open);
  const name = client ? nameOf(client.path) : "";
  const theirs = newest.filter((s) => same(s.fields?.client, name));
  const next = upcoming.find((s) => same(s.fields?.client, name));

  return (
    <Page title="Practice Desk" wide onRefresh={load} aside={<Button kind="primary" icon="plus" onClick={() => logFor(name)}>Log a session</Button>}>
      <StatGrid label="Your practice" items={[
        { key: "active", label: "Active clients", value: clients.filter((c) => (c.fields?.status ?? "active") === "active").length, icon: "users" },
        { key: "next", label: "Next session", value: upcoming[0]?.fields?.date ? when.until(upcoming[0].fields.date) : "None booked", delta: upcoming[0]?.fields?.client, icon: "calendar" },
        { key: "follow", label: "Open follow-ups", value: followUps.length, tone: followUps.length ? "warning" : undefined, icon: "flag" },
      ]} />
      <Split open={!!client} onBack={() => setOpen(null)} backLabel="Clients"
        empty={<Empty icon="user" title="Pick a client" action={{ label: "Log a session", onPress: () => logFor("") }}>Their notes, facts and sessions open here.</Empty>}
        list={clients.length
          ? <List label="Clients" rows={clients.map((c) => ({ key: c.id, title: nameOf(c.path), meta: c.fields?.focus, current: c.id === open, onPress: () => setOpen(c.id) }))} />
          : <Empty icon="user" title="No clients yet" action={{ label: "Log a session", onPress: () => logFor("") }}>A note in Clients/ for each person you work with shows here.</Empty>}
        detail={client && (
          <>
            <Section title={name} note={client.fields?.focus} aside={<Button small icon="plus" onClick={() => logFor(name)}>Log</Button>}>
              <Facts columns={3} items={[
                { label: "Status", value: client.fields?.status ?? "active", icon: "user" },
                { label: "Next session", value: next?.fields?.date ? when.until(next.fields.date) : "None booked", icon: "calendar" },
                { label: "Sessions", value: theirs.length, icon: "clock" },
              ]} />
              {wordsOf(client.body) ? <Note path={client.path} body={wordsOf(client.body)} /> : null}
            </Section>
            <Section title="Sessions" note="Newest first">
              {theirs.length
                ? <Timeline label={\`Sessions with \${name}\`} items={theirs.map((s) => ({
                    key: s.id, at: s.fields?.date ?? s.updatedAt ?? "",
                    title: s.fields?.status === "upcoming" ? "Booked" : "Session",
                    meta: s.fields?.followUp ? \`Follow up: \${s.fields.followUp}\` : undefined,
                    body: wordsOf(s.body) || undefined,
                    icon: s.fields?.status === "upcoming" ? "calendar" : "check-circle",
                  }))} />
                : <Empty title="No sessions yet" action={{ label: "Log the first", onPress: () => logFor(name) }}>Each session you log shows here.</Empty>}
            </Section>
          </>
        )} />
      <Drawer open={logging} onClose={() => setLogging(false)} title="Log a session">
        <Fields label="Session" onSave={(k, v) => setDraft((d) => ({ ...d, [k]: String(v ?? "") }))} fields={[
          { name: "client", label: "Client", kind: "choice", choices: clients.map((c) => nameOf(c.path)), value: draft.client },
          { name: "date", label: "Date", kind: "date", value: draft.date },
          { name: "followUp", label: "Follow-up", kind: "text", value: draft.followUp },
        ]} />
        <Write label="Notes" labelled value={draft.notes} onChange={(notes) => setDraft((d) => ({ ...d, notes }))} onSend={save} send="Save session" />
      </Drawer>
    </Page>
  );
}
`;

/** Rhythm Grid, the Tracker archetype: a `Lead` with a `Ring` for today, the habits as rows to tick, four weeks of
 *  `Days`, a check-in in a `Section`; ticked days kept as one flat list field. Level 24. */
export const RHYTHM_GRID_EXAMPLE_CODE = `import { useEffect, useState } from "react";
import { Button, Choice, Days, Drawer, Empty, Field, Lead, List, Loading, Page, Problem, ready, Ring, Section, toast, vault, when, Write } from "parachute";

type Habit = { id: string; path: string; updatedAt: string | null; fields?: { doneDays?: string[]; cue?: string } };
type Energy = "low" | "steady" | "bright";
const DAY_MS = 86_400_000;
const nameOf = (path: string) => path.replace("Habits/", "");
// the ticked days, or none when the field holds something else (a field written by hand)
const daysOf = (h: Habit) => (Array.isArray(h.fields?.doneDays) ? h.fields.doneDays : []);
// the last n days as keys, oldest first: from today's noon, so a daylight-saving hour never lands two on one date
const lastDays = (n: number) => {
  const noon = (when.parse(when.ymd())?.getTime() ?? Date.now()) + DAY_MS / 2;
  return Array.from({ length: n }, (_, i) => when.ymd(noon - (n - 1 - i) * DAY_MS));
};
// days in a row ticked, up to today (or yesterday, while today is still open)
const streakOf = (done: Set<string>) => {
  const days = lastDays(366).reverse();
  let n = 0;
  for (const day of done.has(days[0]!) ? days : days.slice(1)) { if (!done.has(day)) break; n++; }
  return n;
};

export default function RhythmGrid() {
  const [habits, setHabits] = useState<Habit[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [adding, setAdding] = useState(false);
  const [energy, setEnergy] = useState<Energy>("steady");
  const [line, setLine] = useState("");
  const today = when.ymd();

  const load = () => vault.queryRecords({ pathPrefix: "Habits/", includeFields: true, limit: 50 }).then((r) => { setHabits(r as Habit[]); setError(null); }, setError);
  useEffect(() => { ready().then(load); }, []);

  const toggle = async (h: Habit) => {
    if (!h.updatedAt) return;
    const was = daysOf(h);
    const on = !was.includes(today);
    // a field's list holds 400 at most: keep the last year
    const doneDays = on ? [...was, today].slice(-366) : was.filter((d) => d !== today);
    try {
      const saved: Habit = await vault.updateRecord(h.id, { if_updated_at: h.updatedAt, fields: { doneDays } });
      setHabits((all) => all?.map((x) => (x.id === saved.id ? saved : x)) ?? all);
    } catch { toast("Not saved: it changed somewhere else. Pull to read again.", { error: true }); }
  };
  const add = async (name: string) => {
    if (!name.trim()) return;
    try {
      await vault.createRecord({ path: \`Habits/\${name.trim()}\`, body: "", fields: { doneDays: [] } });
      toast(\`Added \${name.trim()}\`);
      setAdding(false);
      await load();
    } catch { toast("Not added: is there one by that name?", { error: true }); }
  };
  const checkIn = async () => {
    if (!line.trim()) return;
    try {
      await vault.createRecord({ path: \`Checkins/\${when.path(Date.now(), true)}\`, body: line.trim(), fields: { date: today, energy } });
      setLine("");
      toast("Kept");
    } catch { toast("Couldn't keep it", { error: true }); }
  };

  if (error) return <Page title="Rhythm"><Problem error={error} onRetry={load}>Couldn't read your habits.</Problem></Page>;
  if (!habits) return <Page title="Rhythm"><Loading /></Page>;

  const done = habits.filter((h) => daysOf(h).includes(today)).length;
  const counts = lastDays(28).map((day) => habits.filter((h) => daysOf(h).includes(day)).length);
  return (
    <Page title="Rhythm" onRefresh={load}>
      <Lead kicker={when.date(Date.now())} title="Done today" value={\`\${done} of \${habits.length}\`} note="A tick keeps a streak going."
        media={<Ring value={done} of={habits.length} label={\`Today: \${done} of \${habits.length} habits done\`}><span className="pa-t-head">{done}</span></Ring>} />
      <Section title="Habits" aside={habits.length ? <Button small icon="plus" onClick={() => setAdding(true)}>Add</Button> : null}>
        {habits.length
          ? <List label="Today's habits" hideLabel rows={habits.map((h) => {
              const days = new Set(daysOf(h));
              const streak = streakOf(days);
              return { key: h.id, title: nameOf(h.path), meta: streak > 1 ? \`\${streak}-day streak\` : h.fields?.cue, check: days.has(today), done: days.has(today), onPress: () => toggle(h) };
            })} />
          : <Empty icon="check-circle" title="No habits yet" action={{ label: "Add a habit", onPress: () => setAdding(true) }}>Each habit gets a tick a day, and a streak.</Empty>}
      </Section>
      <Section title="Last four weeks" note="A tile a day, deeper for more done">
        <Days label="Habits done a day" counts={counts} />
      </Section>
      <Section title="Check in">
        <Choice label="Energy" value={energy} onChange={setEnergy} options={[
          { value: "low", label: "Low", says: "A slow day: one habit is enough." },
          { value: "steady", label: "Steady", says: "An ordinary day." },
          { value: "bright", label: "Bright", says: "A good day to start something." },
        ]} />
        <Write label="A line about today" labelled placeholder="What stood out?" value={line} onChange={setLine} onSend={checkIn} send="Keep" />
      </Section>
      <Drawer open={adding} onClose={() => setAdding(false)} title="Add a habit">
        <Field label="Habit" placeholder="Morning walk" action="Add" onAction={add} />
      </Drawer>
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
    note: "clients, their sessions and what to follow up, a tap to log one",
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
    needs: 25,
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
    note: "today's habits, a tick each, four weeks at a glance and a line to check in",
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
    needs: 24,
  },
  body: RHYTHM_GRID_EXAMPLE_CODE,
} as const;

/** The examples an AI is handed, in order: what each shows, its record, its code. */
export const APPLET_EXAMPLES_LIST = [
  {
    title: "A client practice desk (the Record screen)",
    shows: "`Page wide` with one primary action in `aside` opening a `Drawer` to log a session (`Fields` and `Write`); a `StatGrid` of the practice; a `Split` of clients beside the one open, as its `Facts`, its note (`Note`) and a `Timeline` of its sessions in `Section`s; `Empty` with a title and an action; dates with `when.ymd` and `when.until`. It uses `Timeline`, so its record says `\"needs\": 25`.",
    record: PRACTICE_DESK_EXAMPLE,
    code: PRACTICE_DESK_EXAMPLE_CODE,
  },
  {
    title: "A habit tracker (the Tracker screen)",
    shows: "a `Lead` with a `Ring` for today, the habits as `List` rows with `check` and `done` and a streak, four weeks of `Days`, and a check-in (`Choice` and `Write`) in `Section`s; the ticked days kept as one flat list field (`doneDays`, the last year) keyed by `when.ymd()`. Its parts are level 24 (`\"needs\": 24`).",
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
folder, the fields (use the vault's own: \`list-types\`), the words. Every part they use, and the rest, with eight whole
screens to start from (a dashboard, a board, a collection, a feed, a planner, a form and these two): ${links.parts}.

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
| \`palette\` | optional: \`"studio"\` (with \`look: "ink"\`), \`"gallery"\` or \`"broadsheet"\` (with \`look: "paper"\`), three more of the app's Looks |
| \`scheme\` | \`"system"\`, \`"light"\`, or \`"dark"\` |
| \`accent\` | a preset (\`terracotta\`, \`slate\`, \`sage\`, \`plum\`, \`ochre\`, \`graphite\`) or a hex colour (\`"#2f5470"\`) |
| \`corners\` | \`"sharp"\`, \`"soft"\`, or \`"round"\` |
| \`density\` | \`"compact"\`, \`"regular"\` (the default) or \`"roomy"\` |
| \`motion\` | \`"flowing"\` or \`"still"\` |
| \`daylight\` | \`true\` or \`false\` (high-contrast monochrome mode for e-ink and bright sun; drops colour overrides) |
| \`fonts\` | \`{ serif?, sans?, mono?, display? }\` — family names the device has, or the app's own Fraunces, Literata and Instrument Sans. Never \`url()\` or \`var()\`; a theme fetches no external fonts. |
| \`colors\` / \`dark\` | optional light (\`colors\`) and dark (\`dark\`) colour overrides for \`bg\`, \`surface\`, \`text\`, \`muted\`, \`line\`, \`accent\`, \`danger\`. Keep readable contrast (at least WCAG AA) between text/muted and bg/surface. |
| \`materials\` | optional: corners, borders, shadows, the type scale, motion times, a gradient and texture for the page's ground, each in its own form (\`docs {topic: "${BUILD_TOPICS.looks}"}\`) |

Do **not** write a \`tokens\` map: it is a v1 key kept only for old themes, and the app reads nothing from it but a corner
and a primary-colour hint.

## Per-setup look (\`parachute/setup\`)

To give one setup (e.g. a Work or Mission Control setup) its own look without changing the rest of Parachute, set top-level
\`theme\` on that \`parachute/setup\` record (at \`Parachute/Setups/<slug>\`, older \`Parachute/Bundles/<slug>\`). It takes the
exact same keys above and overlays the personal theme whenever that setup is active. Read the setup first
(\`query-records { type: "parachute/setup", include_fields: true }\`) and update \`fields: { theme: { ... } }\` with
\`if_updated_at\`.

## A whole Look to try

To offer a look without changing theirs, write it to \`Parachute/Looks/<Name>\`: they preview it and keep it or not.
How, and the five Looks the app carries: \`docs {topic: "${BUILD_TOPICS.looks}"}\`.

## One applet or different screens

- A bespoke style for **one applet alone**: \`docs {topic: "${BUILD_TOPICS.applet}"}\` ("Your own style").
- Different **screens** (the home screen, a vault, a note, Open with) or a different way of drawing the bar's places: a
  frame of their own (\`Parachute/Frame\`), not a theme: \`docs {topic: "${BUILD_TOPICS.frame}"}\`. Which places
  are on the bar is their setup's \`bar\` (\`Parachute/Setups/<slug>\`, older \`Parachute/Bundles/<slug>\`).
- **Any CSS** beyond the keys above: a stylesheet in a Look, \`docs {topic: "${BUILD_TOPICS.looks}#a-stylesheet"}\`.
`;

/** The looks the app carries, a theme's materials, how an AI offers a whole Look without changing the person's, its
 *  stylesheet, and what no look can restyle (`build/theme-and-looks`; T-1256, from the app's docs/THEME.md and
 *  docs/LOOK.md). A Look is an ordinary record in `Parachute/Looks/`: the folder makes it one, with no type or tag. */
export const THEME_AND_LOOKS_RECIPE = `The person's look is one record, \`Parachute/Theme\` (changing it: \`docs {topic: "${BUILD_TOPICS.look}"}\`).
This page is what sits around it: the five Looks the app carries, the materials a theme can set, how to offer a whole
Look without changing theirs, a stylesheet of real CSS, and what no look can restyle.

## Five Looks

Settings → Look has five Looks, each a whole set of values (base look, palette, accent, corners, density, fonts and
materials):

| Look | What it is like | \`look\` / \`palette\` |
|---|---|---|
| Paper | warm linen and espresso: the default | \`paper\` |
| Ink | cool stone, flat and exact | \`ink\` |
| Studio | a drafting table: crisp, square, tracked capital labels | \`ink\` / \`studio\` |
| Gallery | soft white cards afloat on pale grey, round corners | \`paper\` / \`gallery\` |
| Broadsheet | a printed page: large serif heads, strong rules, no corners | \`paper\` / \`broadsheet\` |

\`palette\` picks the family and \`look\` stays the nearer base, so an older app draws it in that base and keeps
\`palette\`. Every colour is derived from these values and held to WCAG AA contrast (4.5:1 for text, 3:1 for controls).

## Materials

An optional \`materials\` object beside the other keys, in \`Parachute/Theme\`, a setup's \`theme\` or a Look. Each
value has its own form; a value outside it is ignored without an error, and the built-in one stands. No value takes
\`url(\`, \`var(\`, \`attr(\`, \`env(\`, \`image-set(\`, a \`;\`, a brace, a comment or a backslash.

| Key | Takes | Sets |
|---|---|---|
| \`radius\` | \`{ control, input, card }\`: \`0\`–\`28px\` each (a number is px); \`control\` may be \`"pill"\` | the corners, in place of the \`corners\` dial's |
| \`border\` | \`"1px"\`, \`"1.5px"\` or \`"2px"\` | borders and dividers |
| \`shadow\` | \`{ card, sheet, seg }\`: \`"none"\`, or one to three layers of \`[inset] <x> <y> [<blur> [<spread>]] <colour>\`, each length within ±64px | the depth of cards, sheets and the segmented control |
| \`type\` | \`titleWeight\` \`300\`–\`800\`; \`scale\` \`1.125\`–\`1.333\`; \`titleTrack\` \`-0.04em\`–\`0.04em\`; \`label\` \`"plain"\`, \`"caps"\` or \`"small-caps"\` | the title's weight and tracking, every text size as steps of the scale, how labels are set |
| \`motion\` | \`quick\`, \`state\`, \`sheet\`: \`0\`–\`400\` ms; \`ease\`: the four numbers of a cubic-bezier (x \`0\`–\`1\`) | the times and the arriving curve. Still is still whatever they say |
| \`ground\` | \`linear-gradient(…)\` or \`radial-gradient(…)\`: an optional direction or shape, then two to six colours | the page's ground; its colours are clamped so text keeps 4.5:1 on it |
| \`texture\`, \`textureStrength\` | \`"none"\`, \`"grain"\`, \`"linen"\`, \`"dots"\` or \`"grid"\`; \`0\`–\`0.12\` (\`0.05\` if left out) | a fine texture over the ground, drawn in the ink |

\`\`\`json
"materials": {
  "radius": { "control": "pill", "input": "12px", "card": "20px" },
  "border": "1.5px",
  "shadow": { "card": "0 1px 2px rgb(0 0 0 / 0.1), 0 12px 32px -12px rgb(0 0 0 / 0.34)", "sheet": "none" },
  "type": { "titleWeight": 650, "scale": 1.25, "label": "small-caps" },
  "motion": { "quick": 120, "state": 160, "sheet": 240 },
  "texture": "grain",
  "textureStrength": 0.06
}
\`\`\`

- Change colours with \`accent\` and \`colors\` / \`dark\`, not a gradient: \`ground\` is for the page's ground only.
- Daylight keeps the corners and the type, and draws its own borders: no shadows, no gradient, no texture.
- A setup's \`theme\` may carry materials too; each value it gives wins over the person's.
- An older app ignores \`materials\` and keeps the key as it is.
- \`faces\` (a font file attached to the theme record) is read and checked but not drawn yet: leave it out.

## Offer a Look without changing theirs

When the person wants to try a look, or you want to offer one, write it as a Look of its own instead of changing
\`Parachute/Theme\`. Writing it changes nothing on screen: the app offers it on the line above the bar (*Claude made a
look: Harbor · Preview*) and under **Yours** in Settings → Look. They preview it on their own device, flip between
**Mine** and **Preview** on any screen, and tap **Keep** or not; Keep saves the look they had as
\`Parachute/Looks/Previous\`, so one tap brings it back.

\`\`\`json
create-record {
  "path": "Parachute/Looks/Harbor",
  "fields": {
    "by": "Claude",
    "look": "ink",
    "accent": "#2f5470",
    "corners": "round",
    "density": "roomy",
    "materials": { "shadow": { "card": "0 1px 2px rgb(0 0 0 / 0.12), 0 10px 28px -12px rgb(0 0 0 / 0.4)" }, "texture": "grain" }
  },
  "body": "A calm, dark blue look with soft depth.\\n\\n\`\`\`css\\n.pa-card { border-inline-start: 3px solid var(--accent); }\\n\`\`\`\\n"
}
\`\`\`

- A Look is an ordinary record in their home vault at \`Parachute/Looks/<Name>\`, with no type and no tag: the folder
  makes it a Look, and the last part of the path is its name. The app follows the folder live; you find the Looks
  there with \`query-records { path_prefix: "Parachute/Looks/", include_fields: true }\`.
- The theme's keys sit at the top of \`fields\`, the same keys as \`Parachute/Theme\`; \`by\` (40 characters at most) is
  who made it, shown beside its name. Its stylesheet, if it has one, is in fenced \`css\` blocks in its body
  ([A stylesheet](#a-stylesheet)), and is previewed and kept with it.
- To change a Look you offered, read it and \`update-record\` with \`if_updated_at\`. Leave alone
  \`Parachute/Looks/Previous\` (the app's way back) and the Looks the person saved.
- Tell them its name, and that they can preview it in Settings → Look, under Yours, and keep it or not. Write it into
  \`Parachute/Theme\` only when they ask you to make it theirs.

## A stylesheet

A Look, and \`Parachute/Theme\` itself, can carry real CSS: fenced \`css\` blocks in its body. The app joins the blocks
in order; the words around them are for people and are ignored. A body with no \`css\` block has no stylesheet.

\`\`\`css
.pa-card { box-shadow: 0 1px 0 var(--line), 0 18px 40px -22px rgb(0 0 0 / .35); }
.launcher-group { margin-block: 14px; }
@keyframes settle { from { transform: translateY(6px); opacity: .85; } }
.pa-list li { animation: settle var(--t-state) var(--ease-out) both; }
\`\`\`

- **Propose it as a Look.** A stylesheet runs on a device only while it is previewed there, or after the person taps
  **Keep** there. One written straight into \`Parachute/Theme\` waits on every device: the line above the bar says *Your
  look has changed* with **Preview**, and the device keeps drawing the look it kept. A kept sheet is held on the device
  by its hash, so it works offline; **Off on this device** in Settings → Look turns it off there.
- **Where it runs:** the frame's screens (the home screen, Applets, a vault, a note, Open with) and each applet's own
  screen. Never in Daylight or under **Built-in look here**, and never on what the app keeps for itself: Settings,
  the bar, the PIN, the idle lock, the update line and every card that asks the person something; not in an embed or
  an applet's section in Settings.
- **What it may do:** any CSS inside the frame: selectors, nesting, \`@media\`, \`@supports\`, \`@container\`,
  \`@layer\`, \`@keyframes\`, \`@property\`, \`@starting-style\`, \`@scope\`. It wins over the kit and the frame's
  screens; an applet's own CSS wins over it unless it says \`!important\`. The contrast clamp holds for the dials and
  materials, not for what a stylesheet writes: its legibility is yours.
- **What is cut:** anything that could load or send. \`url()\` (except a still \`data:\` image: JPEG, PNG, WebP or a
  plain SVG), \`image()\`, \`image-set()\`, \`src()\`, \`element()\`, \`@import\`, \`@font-face\` (a look's fonts are
  \`fonts\`), \`@namespace\`, \`@page\` and any other at-rule: the declaration holding one is cut, its neighbours stay.
  A sheet over 64 KB or 2,000 rules, nested more than 64 deep, or whose braces, brackets or strings don't close is
  refused whole, and Settings → Look says why.
- **Still is still:** with reduce motion, on an e-paper screen, under a \`still\` theme or in Daylight, nothing a
  stylesheet animates moves.
- **While a stylesheet runs, the frame asks first** before a link out, a write or a save, on the app's own sheet.
- Change colours with the dials (\`accent\`, \`colors\`), and write rules on the tokens (\`var(--accent)\`,
  \`var(--surface)\`, \`var(--line)\`). Check it in light and dark, and know that Daylight draws without it.

## What no look restyles

What asks the person something, or is their way back, is always drawn in Parachute's built-in look, under any theme,
setup theme or Look preview: approval cards, every sheet, the way to Settings and Settings itself, the lock screen, the
line that offers an update or a Look preview, and the self-test. Only density (their text size) stays theirs. So no
look can hide or disguise an approval, and Settings → Look always stays readable. Don't try to restyle these from a
theme, a frame or an applet.

If a look ever makes the app hard to read: Settings → Look → **Built-in look here** draws the built-in look on that
device until it is turned off; on the web, \`?look=built-in\` in the address does the same for one visit.
`;

/** How to change the person's frame (`build/change-your-frame`; T-1256, from the app's docs/CHANGE-YOUR-FRAME.md and
 *  docs/NAVIGATION.md): the screens around their notes as one record, its files and components, pages of its own at
 *  `/f/<slug>`, and its own navigation in the bounded `Bar` slot. Core types the record `parachute/frame`. */
export const FRAME_RECIPE = `The **frame** is the screens around the person's notes in the Parachute app: the home screen, Applets, a vault, a
note and **Open with…**. The app has a built-in frame. Theirs is **one record** in their home vault, \`Parachute/Frame\`:
a TSX module that may have files beside it, import their components, add pages of its own and draw the navigation.
Sign-ins, grants and approval cards stay the app's, and so do Applets, the Inbox and Settings: no frame can hide them.

A frame is for arranging the app's own screens. Colours, type and spacing are the look
(\`docs {topic: "${BUILD_TOPICS.look}"}\`); one new screen over their records is an applet
(\`docs {topic: "${BUILD_TOPICS.applet}"}\`).

## The recipe

1. **Read what is there:** \`query-records { type: "parachute/frame", include_fields: true }\` in the home vault. If a
   frame comes back, change that one with \`update-record\` and \`if_updated_at\` (one frame per vault; if
   \`Parachute/Frame\` is taken by a record without the type, read it and ask the person). If none does,
   start from the built-in frame: the person taps Settings → You → Frame → **Make this mine** (it copies the built-in
   frame in as \`Parachute/Frame\`), or you write one from its code,
   [src/frame/default-frame.tsx](https://github.com/ParachuteComputer/parachute/blob/next/src/frame/default-frame.tsx).
2. **Write the module.** Its **default export is the frame**, a React component. It may import only \`react\`,
   \`react-dom\`, \`react-dom/client\`, \`react/jsx-runtime\`, \`react-router\` and \`@parachute/frame\`, plus its own
   files and the home vault's components ([Files and components](#files-and-components)). Keep the routes you don't
   change: \`/applets\`, \`/v/:vault\`, \`/v/:vault/n/:id\` and \`*\`. Draw \`<Sheet />\` once.
3. **Check it** where you can run the app's code: \`npx vite-node scripts/check-applet.ts --frame Frame.tsx\` in a
   checkout of the app (its own files in \`Frame/\` beside it) says whether it compiles, has a frame to show, imports
   only what a frame may, and draws the navigation. Everything \`@parachute/frame\` gives is typed in
   [src/frame/parachute-frame.d.ts](https://github.com/ParachuteComputer/parachute/blob/next/src/frame/parachute-frame.d.ts).
4. **Say what changed** in one plain line, \`change_note\` in its fields ("Added a week page"). The card shows it above
   the code's diff.
5. **Tell the person.** Nothing runs until they tap **Use it** on the card their app shows the next time it reads the
   frame; where frames run sealed, they can **Preview it first**. You can't approve it for them.

## The record

| Part | What goes in it |
|---|---|
| \`path\` | \`Parachute/Frame\`. Its files are records under it: \`Parachute/Frame/<name>\` |
| \`extension\` | \`"tsx"\` (or \`"jsx"\`) |
| \`types\` | \`["parachute/frame"]\` (\`parachute-frame\` is this type's old name: write the type, never the tag) |
| \`fields\` | \`change_note\`: one line on what this version changes. \`based_on\`, set by Make this mine: leave it as it is |
| \`body\` | the module |

\`\`\`json
create-record {
  "path": "Parachute/Frame",
  "extension": "tsx",
  "types": ["parachute/frame"],
  "fields": { "change_note": "A home screen of what changed lately, a week page, and the places by name" },
  "body": "<the module below>"
}
\`\`\`

The frame runs inside the app's router, so \`react-router\`'s \`Routes\`, \`Route\`, \`Link\`, \`useParams\` and
\`useLocation\` work. It runs sealed: no network, no storage of its own, no reach into the app's page. It reads the
person's vaults through \`@parachute/frame\` (read only), and it moves them only on a tap.

\`\`\`tsx
import { useEffect } from "react";
import { Link, Route, Routes, useLocation } from "react-router";
import { Card, closeSheet, Empty, installLongPress, Launcher, Loading, NoteRoute, noteHref, Sheet, titleOf, useBar, useHome, useVaultQuery, useVaults, VaultView } from "@parachute/frame";

function Presses() {
  const location = useLocation();
  useEffect(() => installLongPress(), []);
  useEffect(() => { closeSheet(); }, [location.key]);
  return null;
}

function NoteRouteKeyed() {
  const location = useLocation();
  return <NoteRoute key={location.key} />;
}

/** Notes in the main vault changed since \`since\` (an ISO date), newest first. */
function Changed({ since, limit }: { since?: string; limit: number }) {
  const home = useVaults().find((v) => v.home) ?? null;
  const read = useVaultQuery(home, (r) => r.queryNotes({ orderBy: "updated_at", sort: "desc", limit }), [home?.key, limit]);
  if (!home || read.state === "loading") return <Loading />;
  if (read.state === "error") return <p>{read.error}</p>;
  const notes = read.data.filter((n) => !since || (n.updatedAt ?? n.createdAt) >= since);
  if (notes.length === 0) return <Empty>Nothing changed.</Empty>;
  return <ul>{notes.map((n) => <li key={n.id}><Link to={noteHref(home.key, n.id)}>{titleOf(n)}</Link></li>)}</ul>;
}

function Today() {
  const { bar } = useHome();
  return (
    <main className="screen">
      <h1>Today</h1>
      <Card title="Lately"><Changed limit={8} /></Card>
      <Card title="On your bar"><p>{bar.length} applets pinned. <Link to="/applets">All applets</Link> · <Link to="/f/week">This week</Link></p></Card>
    </main>
  );
}

function Week() {
  const since = new Date(Date.now() - 7 * 86_400_000).toISOString();
  return (
    <main className="screen">
      <h1>This week</h1>
      <Changed since={since} limit={50} />
      <p><Link to="/">Back to today</Link></p>
    </main>
  );
}

/** The navigation: the bar's places, by name. Applets, the Inbox and Settings are drawn beside it by the app. */
export function Bar() {
  const bar = useBar();
  if (!bar) return null;
  const column = bar.layout === "column";
  return (
    <nav aria-label="Places" style={{ display: "flex", flexDirection: column ? "column" : "row", gap: 8, padding: 8, overflow: "auto" }}>
      {bar.places.map((p) => (
        <Link key={p.href} to={p.href} aria-current={p.current ? "page" : undefined} style={{ fontWeight: p.current ? 700 : 400, whiteSpace: "nowrap" }}>
          {p.name}{p.count > 0 ? \` (\${p.count})\` : ""}
        </Link>
      ))}
    </nav>
  );
}

export default function Frame() {
  return (
    <>
      <Presses />
      <Routes>
        <Route path="/" element={<Today />} />
        <Route path="/f/week" element={<Week />} />
        <Route path="/applets" element={<Launcher />} />
        <Route path="/v/:vault" element={<VaultView />} />
        <Route path="/v/:vault/n/:id" element={<NoteRouteKeyed />} />
        <Route path="*" element={<Today />} />
      </Routes>
      <Sheet />
    </>
  );
}
\`\`\`

## Files and components

- **Files of its own**, beside it: \`import { Week } from "./week"\` reads \`Parachute/Frame/week\` (TSX or JSX), and
  \`import "./styles.css"\` reads the CSS record \`Parachute/Frame/styles\`. A name is lower-case letters, digits and
  \`-\`, up to 40 characters; up to 24 files. Files may import each other and the runtime, not components.
- **Components of the home vault:** \`import Clock from "component:clock"\` reads the component whose id is \`clock\`
  from the main vault (its own, not a pointer to someone else's). A component may import only the runtime; up to 8.
- Everything a frame imports is read with it and is **inside what the person approves**: a change to the frame, a file
  or a component makes the card ask again, and says what changed.

## Pages of its own: \`/f/<slug>\`

A frame can add pages at \`/f/<slug>\`: one lower-case word, or words joined by \`-\` (\`/f/week\`,
\`/f/reading-list\`). Add a \`<Route path="/f/week" … />\` and link to it; \`call("nav.go", { to: "/f/week" })\` works
on a tap. A slug the app uses for itself (\`/f/settings\`, \`/f/applets\`, \`/f/inbox\` and the like) is refused, so a
frame's page can never pass for one of the app's own screens.

## Its own navigation: \`Bar\`

Export a component named **\`Bar\`** from the frame's module and it draws the bar's places its own way, in a slot the
app gives it:

- It runs in a second sealed frame, in the box the places take: a strip at the foot on a phone, a column at the side
  from 960 px. **Applets, the Inbox and Settings stay the app's own**, beside the slot and outside it, in the app's
  look: it can't cover, move or remove them.
- \`useBar()\` tells it what to draw: \`places\` (each with \`href\`, \`name\`, \`glyph\`, \`count\`, \`current\`, and
  \`home\` or \`fresh\`), \`here\`, and \`layout\` (\`"strip"\` or \`"column"\`); null until the app has said. A
  \`<Link to={place.href}>\` goes there on a tap, or to a page of the frame's own. That is all it can do: it reads no
  vault, pins nothing, writes nothing and opens nothing outside the app.
- If it throws, leaves its page or goes quiet for 10 seconds, the app's own places come back, and Settings → You →
  Frame offers **Try its navigation again**. A frame without \`Bar\` keeps the app's own places.
- The card tells the person **Draws your navigation.** for a frame that has one.
- \`Bar\` *imported* from \`@parachute/frame\` is something else: a screen's top bar, with Back and a title.

Whether every app gives a frame this slot is still to be decided: it is built, and waits on that decision. Offer
the person their own navigation as something to try, not a promise.

## What \`@parachute/frame\` gives

- Screens: \`Launcher\` (Applets, \`/applets\`), \`NotesHome\`, \`VaultView\`, \`NoteRoute\` (key it by
  \`location.key\`), \`NoteView { note?, above? }\`, \`NoVault\`, and \`Sheet\` (Open with…; draw it once) with
  \`openSheet\`, \`closeSheet\` and \`installLongPress\`.
- Reading: \`useVaults\`, \`useVault\`, \`useVaultQuery(vault, (reader) => …, deps)\` (\`{ state, data }\`),
  \`readerFor\`, \`useApplets\`, \`useDefaults\`, \`useOpenWith\`, \`useHome\` (the bar's pins, the home applet, groups),
  \`useShownAgain\`, and \`noteHref\`, \`titleOf\`, \`folderOf\`.
- On a tap only: \`pinApplet\`, \`startApplet\`, and \`call(method, params)\` for anything else.
- Inside your \`Bar\`: \`useBar\`.
- The kit's parts (\`Note\`, \`Markdown\`, \`List\`, \`Card\`, \`Field\`, \`Empty\`, \`Page\`, \`Loading\`, \`Problem\`,
  \`Button\` and the rest), in the person's look: \`docs {topic: "${BUILD_TOPICS.parts}"}\`.

Three whole frames (a home dashboard, a grouped launcher with its own navigation, a reading-first note screen):
[docs/CHANGE-YOUR-FRAME.md](https://github.com/ParachuteComputer/parachute/blob/next/docs/CHANGE-YOUR-FRAME.md).

## What the person sees, and the way back

- A frame runs only once the app's self-test has passed on the device. The card says first **Can read all your
  vaults.**, then the change note, **See code diff**, what changed in what it imports, and each file and component by
  name. On a device that holds their key, **Use it** is a signed approval of that exact code.
- **Preview it first**, where frames run sealed, runs it under the app's own line *Preview · not approved*: it can
  read, to draw itself, and everything that moves or writes is refused.
- If the frame stops with an error, the built-in one takes its place until its code changes, and Settings says what
  it said. If only its \`Bar\` stops, only the navigation goes back to the app's own.
- The way back is always theirs: Settings → You → Frame → **Use the built-in frame** (theirs stays in the vault), or
  deleting the record \`Parachute/Frame\`.

The bar's places, the first screen and groups are the person's setup, not the frame: \`Parachute/Setups/<slug>\`
(older \`Parachute/Bundles/<slug>\`; \`docs {topic: "${BUILD_TOPICS.look}"}\` says how a setup takes its own look).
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
