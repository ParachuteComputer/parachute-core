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
 * Make it look like Parachute (T-476; Aaron, 12-01: "enough coherence and consistency that its easy for people and
 * agents like tailwind is"). What an AI does when the ask goes past a plain list: for each thing people ask for, the
 * part that draws it. Each row is from a measured miss: ten asks to Sonnet and Haiku with the recipe as it was, scored
 * by the app's own design rules (src/kit/conformance.ts), broke a rule in 14 of 20 applets: a pill for a status, a bar
 * for progress, a px font for a big number, a raw date input, a colour because the person said "blue".
 */
export function appletLook(links: AppletLinks): string {
  return `## Make it look like Parachute

The parts carry the look: the person's colours, type, spacing and motion, light and dark, phone and computer. An
applet built only from parts looks like the rest of their app with **no CSS at all**, and most applets need none.
Before you write an element or a style, find the part: ${links.parts} lists every part with when to use it, what to
use instead, its props and an example. Whole applets to copy from: ${links.examples}.

| They ask for | Build it with |
|---|---|
| a status tag, a coloured label, a pill | \`<Tag>Active</Tag>\` in a row's \`meta\` or \`aside\`; \`<Tag wants>Overdue</Tag>\` for the one that wants them, or \`under: "Overdue"\` across the foot of a row that wants them as a whole. A tag is always a word: colour alone never carries meaning. |
| big numbers, a dashboard | \`<div className="pa-grid">\` of a few \`<Figure label="Overdue" value={1} />\`; then the \`List\`. |
| a progress bar | \`<Meter value={3} of={5} label="Stretch: 3 of 5" />\`, with the numbers in words beside it (\`<Row quiet>\`). A run of days is \`<Days counts={…} />\`. |
| two things on one line, a word at each end | \`<Row>\` (\`quiet\` for the small line under a title). Never a flex box of your own. |
| a board, kanban, columns | \`<Page wide>\`, a \`pa-grid\`, one \`List\` per column; a row's \`onPress\` opens a \`Drawer\` that moves it. |
| a grid of cards | A \`pa-grid\` of \`Card\`s for a few things; rows of many things are a \`List\`. |
| a detail panel, a popup | \`Drawer\`. |
| a form; a date, number or choice to pick | \`Fields\` (\`kind\`: \`date\`, \`number\`, \`choice\`, \`yesno\`, \`text\`), each changed where it stands. One line with its button: \`Field\`. Longer text: \`Write\`. |
| a table | \`Table\`. |
| a week, a calendar | A \`List\` per day, its label \`when.day(date)\` (it says "Today"), in a \`pa-grid\`. |
| tabs, filters | \`Tabs\`. |
| "make it pretty", dark, blue, rounded, or a brand style | The look is the person's, set once for the whole app. By default (when they didn't ask for a specific style), build on the parts with no colour, font, size, corner or shadow of your own. When they ask to change the app's look (or say yes to "It follows your Parachute look; want me to change the look itself?"), read and update \`Parachute/Theme\` directly (\`docs {topic: "build/change-the-look"}\`) — it restyles the app and every applet live. When they ask for a style meant for this one applet alone, follow **Your own style** below. |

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

Dates: show one with \`when.short(t)\` or \`when.day(t)\`. Today as a field holds it is
\`when.stamp(Date.now()).slice(0, 10)\` ("2026-12-01"); dates of that shape compare as text. Never \`getFullYear\`,
\`toISOString().slice\`, \`toLocaleDateString\` or \`Intl\`.

When no part draws it (a chart, a map): a small component of your own in the same file, with one
\`<style>\` on the theme's variables (or your requested style under **Your own style**). Colours \`var(--bg)\`, \`--surface\`, \`--text\`, \`--muted\`,
\`--line\`, \`--accent\`, \`--danger\`, \`--primary\`; text sizes \`var(--fs-title)\`, \`--fs-head\`, \`--fs-lead\`,
\`--fs-body\`, \`--fs-small\`, \`--fs-label\`; space \`var(--pad)\`, \`var(--gap)\`; rules \`var(--line-row)\`,
\`var(--line-card)\`; corners \`var(--radius)\`, \`var(--radius-card)\`.

Check before you save. None of these is in the code:

- \`<button>\`, \`<input>\`, \`<select>\`, \`<textarea>\`, \`<ul>\`, \`<ol>\`, \`<a>\`, \`<h1>\`, \`<main>\`: each has a part.
- a hex, \`rgb()\` or named colour, a \`font-size\`/\`fontSize\` outside \`var(--fs-…)\`, a \`font-family\`, or \`border-radius: 999px\` — unless the person asked for a style of their own; then follow **Your own style** above.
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

Draw with these; they follow the person's theme, so the applet looks like the rest of the app. Don't write a raw
\`<input>\` or \`<button>\` where one fits. By default leave their styling alone and use your own CSS only for what no
part draws; when the person asks for a custom style, follow **Your own style** below.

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

- Every part, with when to use it, its props and an example: ${links.parts}. Three whole applets (a list you add
  to and tick, a dashboard with a drawer, a form that logs records): ${links.examples}.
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
// Three worked examples (T-476): whole applets to copy from, each one past a plain list in a different way. Each is
// checked by the app's own checker with no finding (\`npx vite-node scripts/check-applet.ts … --strict\` in
// ParachuteComputer/parachute) and was run in the app; the contract suite writes each through the door with no warning.
// ---------------------------------------------------------------------------------------------------------------------

/** A dashboard: three figures, every project by stage, and a drawer that changes one. */
export const PROJECTS_EXAMPLE_CODE = `import { useEffect, useState } from "react";
import { Drawer, Empty, Fields, Figure, List, Loading, Page, Problem, ready, toast, vault, when } from "parachute";

type Project = { id: string; path: string; updatedAt: string | null; fields?: { stage?: string; due?: string; budget?: number; client?: string } };
const STAGES = ["idea", "doing", "done"];
const LABEL: Record<string, string> = { idea: "Ideas", doing: "In progress", done: "Done" };
const name = (p: Project) => p.path.replace("Projects/", "");

export default function Projects() {
  const [projects, setProjects] = useState<Project[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const load = () =>
    vault.queryRecords({ pathPrefix: "Projects/", includeFields: true }).then((found: Project[]) => { setProjects(found); setError(null); }, setError);
  useEffect(() => { ready().then(load); }, []);
  if (error) return <Page title="Projects"><Problem error={error} onRetry={load}>Couldn't read your projects.</Problem></Page>;
  if (projects === null) return <Page title="Projects"><Loading /></Page>;

  // today as a field holds a date ("2026-12-01"): dates of that shape compare as text
  const today = when.stamp(Date.now()).slice(0, 10);
  const late = (p: Project) => p.fields?.stage !== "done" && !!p.fields?.due && p.fields.due < today;
  const doing = projects.filter((p) => p.fields?.stage === "doing");
  const budget = doing.reduce((sum, p) => sum + (p.fields?.budget ?? 0), 0);
  const open = projects.find((p) => p.id === openId) ?? null;
  const save = async (field: string, value: unknown) => {
    if (!open) return;
    try {
      // the saved record comes back: keep it, so the next change carries its new updatedAt
      const saved: Project = await vault.updateRecord(open.id, { if_updated_at: open.updatedAt, fields: { [field]: value } });
      setProjects((all) => (all ?? []).map((p) => (p.id === saved.id ? { ...p, ...saved, fields: { ...p.fields, [field]: value } } : p)));
      toast("Saved");
    } catch (e) {
      const elsewhere = (e as { status?: number }).status === 409;
      toast(elsewhere ? "Not saved: it changed somewhere else" : "Not saved: try again", { error: true });
      if (elsewhere) await load();
      throw e; // Fields puts the old value back
    }
  };
  return (
    <Page title="Projects" onRefresh={load} wide>
      <div className="pa-grid">
        <Figure label="In progress" value={doing.length} />
        <Figure label="Overdue" value={projects.filter(late).length} />
        <Figure label="Budget in progress" value={budget.toLocaleString()} />
      </div>
      {projects.length === 0 ? <Empty>No projects yet. Ask your AI to add one.</Empty>
        : <div className="pa-grid">
            {STAGES.map((stage) => {
              const rows = projects.filter((p) => (p.fields?.stage ?? "idea") === stage);
              return <List key={stage} label={\`\${LABEL[stage]} · \${rows.length}\`} rows={rows.map((p) => ({
                key: p.id, title: name(p), meta: p.fields?.client || undefined,
                aside: p.fields?.due ? when.short(p.fields.due) : undefined,
                under: late(p) ? "Overdue" : undefined, onPress: () => setOpenId(p.id),
              }))} />;
            })}
          </div>}
      <Drawer open={!!open} onClose={() => setOpenId(null)} title={open ? name(open) : undefined}>
        {open && <Fields label="This project" onSave={save} fields={[
          { name: "stage", kind: "choice", choices: STAGES, value: open.fields?.stage ?? "idea" },
          { name: "due", kind: "date", value: open.fields?.due ?? "" },
          { name: "budget", kind: "number", value: open.fields?.budget ?? 0 },
        ]} />}
      </Drawer>
    </Page>
  );
}
`;

/** A form that logs a record: fields held as state until the button saves them, then the newest ten and a total. */
export const RUNS_EXAMPLE_CODE = `import { useEffect, useState } from "react";
import { Button, Empty, Fields, List, Loading, Page, Problem, ready, toast, vault, when } from "parachute";

type Run = { id: string; path: string; fields?: { date?: string; km?: number; felt?: string } };
const today = () => when.stamp(Date.now()).slice(0, 10);

export default function Runs() {
  const [runs, setRuns] = useState<Run[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  // the run being written: a form is state until it is saved as a record
  const [draft, setDraft] = useState<{ date: string; km: number | null; felt: string }>({ date: today(), km: null, felt: "ok" });
  const [busy, setBusy] = useState(false);
  const load = () =>
    vault.queryRecords({ pathPrefix: "Runs/", includeFields: true, orderBy: "date", sort: "desc", limit: 50 })
      .then((found: Run[]) => { setRuns(found); setError(null); }, setError);
  useEffect(() => { ready().then(load); }, []);
  const add = async () => {
    if (!draft.date) { toast("Pick a date first", { error: true }); return; }
    if (!draft.km || draft.km <= 0) { toast("Add a distance first", { error: true }); return; }
    setBusy(true);
    try {
      // a name of its own for each: the run's day, then this moment to the second
      await vault.createRecord({ path: \`Runs/\${draft.date} at \${when.path(Date.now(), true).slice(11)}\`, body: "", fields: { date: draft.date, km: draft.km, felt: draft.felt } });
      toast("Logged");
      setDraft({ date: today(), km: null, felt: "ok" });
    } catch {
      toast("Not logged: try again", { error: true });
    }
    setBusy(false);
    await load();
  };
  const month = today().slice(0, 7);
  const total = (runs ?? []).filter((r) => r.fields?.date?.startsWith(month)).reduce((sum, r) => sum + (r.fields?.km ?? 0), 0);
  return (
    <Page title="Runs" kicker={runs ? \`\${total.toFixed(1)} km this month\` : undefined} onRefresh={load}>
      <Fields label="A new run" onSave={(field, value) => setDraft((d) => ({ ...d, [field]: value }))} fields={[
        { name: "date", label: "Date", kind: "date", value: draft.date },
        { name: "km", label: "Distance (km)", kind: "number", value: draft.km },
        { name: "felt", label: "How it felt", kind: "choice", choices: ["easy", "ok", "hard"], value: draft.felt },
      ]} />
      <div className="pa-actions"><Button kind="primary" busy={busy} onClick={add}>Log this run</Button></div>
      {error ? <Problem error={error} onRetry={load}>Couldn't read your runs.</Problem>
        : runs === null ? <Loading />
        : runs.length === 0 ? <Empty>No runs yet. Log one above.</Empty>
        : <List label="Last ten" rows={runs.slice(0, 10).map((r) => ({
            key: r.id, title: \`\${(r.fields?.km ?? 0).toFixed(1)} km\`, meta: r.fields?.felt,
            aside: r.fields?.date ? when.short(r.fields.date) : undefined,
          }))} />}
    </Page>
  );
}
`;

export const PROJECTS_EXAMPLE = {
  "path": "Parachute/Applets/Projects",
  "extension": "tsx",
  "types": [
    "parachute/applet"
  ],
  "fields": {
    "contract": 2,
    "slug": "projects",
    "name": "Projects",
    "glyph": "\u25a6",
    "note": "three figures, then every project by stage; tap one to change it",
    "access": [
      {
        "vault": "here",
        "allow": [
          {
            "path": "Projects/",
            "verbs": [
              "read",
              "update"
            ]
          }
        ]
      }
    ],
    "needs": 12
  },
  body: PROJECTS_EXAMPLE_CODE
} as const;

export const RUNS_EXAMPLE = {
  "path": "Parachute/Applets/Runs",
  "extension": "tsx",
  "types": [
    "parachute/applet"
  ],
  "fields": {
    "contract": 2,
    "slug": "runs",
    "name": "Runs",
    "glyph": "\u2197",
    "note": "log a run; the last ten and this month's distance",
    "access": [
      {
        "vault": "here",
        "allow": [
          {
            "path": "Runs/",
            "verbs": [
              "read",
              "create"
            ]
          }
        ]
      }
    ],
    "opens": [
      {
        "type": "run",
        "path": "Runs/"
      }
    ],
    "needs": 3
  },
  body: RUNS_EXAMPLE_CODE
} as const;

/** The examples an AI is handed, in order: what each shows, its record, its code. */
export const APPLET_EXAMPLES_LIST = [
  { title: "A list you add to and tick", shows: "the plain shape: read, a line to add, a row that ticks. `Page`, `Field`, `List`, `Empty`, `Loading`, `Problem`, `toast`, `when`. No CSS.", record: APPLET_EXAMPLE, code: APPLET_EXAMPLE_CODE },
  { title: "A dashboard with a drawer", shows: "figures (`Figure`) on a `pa-grid`, a `List` per stage, a status as a word (`under: \"Overdue\"`), today as a date, and a `Drawer` with `Fields` that changes the record. No CSS.", record: PROJECTS_EXAMPLE, code: PROJECTS_EXAMPLE_CODE },
  { title: "A form that logs a record", shows: "`Fields` as a form (a date, a number, a choice) held as state until the `Button` saves it as a new record; a total in the page's `kicker`; records ordered by a field. No CSS.", record: RUNS_EXAMPLE, code: RUNS_EXAMPLE_CODE },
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
