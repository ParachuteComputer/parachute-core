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

/** The docs topics the three texts are served under (docs-tool.ts), and the site's pages of the same names. */
export const BUILD_TOPICS = {
  choose: "build/page-or-applet",
  livePage: "use/claude-artifacts",
  applet: "build/make-an-applet",
} as const;

/** Where the two recipes are, in the words of the channel this copy is served on. */
export interface RecipeLinks {
  livePage: string;
  applet: string;
}

/** Where it should live. `links` names the two recipes as this channel reaches them. */
export function pageOrApplet(links: RecipeLinks): string {
  return `There are two ways to give someone a screen over their records. Both read and write the same records, so
choosing one never locks them in.

| | A live page | An applet |
|---|---|---|
| Lives | in this chat app (an artifact) | in the Parachute app: phone, computer, browser |
| Is | one HTML page the chat app keeps | one record in the vault, tagged \`applet\`, with its code in its body |
| You make it with | the chat app's own page or artifact tool | \`create-record\`; you change it with \`update-record\` |
| It reads and writes through | this connector's tools, on each viewer's own connection | the app's kit, only in the folders it asks for |
| It runs | when opened | after the person taps Allow on its card in the app; a change asks again |

## Choose

1. **The person said where** ("an artifact", "a page here", "in my Parachute app", "an applet", "on my phone"): do that.
2. **This chat app can't build a page that calls a connector** (most apps other than Claude today, and any coding
   agent or local model): an applet. Don't write a page that can't reach the vault.
3. **Otherwise go by use.** Something to look at now, an idea to try, a view to keep beside this conversation: a live
   page. Something they will open most days, on their phone, without opening a chat, or beside their other applets:
   an applet.
4. **Still unsure: ask once**, in one sentence: "Should this live here in our chat, or in your Parachute app?"
   Recommend the app for anything they will come back to; a page here is for a look right now. Say the question in
   their words: never "artifact" or "applet" unless they said it.

Then follow the recipe: ${links.livePage} for a live page, ${links.applet} for an applet. Read it before you write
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

type Task = { id: string; path: string; updatedAt: string; fields?: { status?: string; due?: string } };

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
  path: "Applets/Tasks",
  extension: "tsx",
  tags: ["applet"],
  fields: {
    applet: {
      contract: 2,
      id: "tasks",
      name: "Tasks",
      glyph: "✓",
      note: "what's open, a line to add one, a tap to tick one done",
      access: [{ vault: "here", allow: [{ path: "Tasks/", verbs: ["read", "create", "update"] }] }],
    },
    opens: [{ type: "task", path: "Tasks/" }],
  },
  body: APPLET_EXAMPLE_CODE,
} as const;

/** The applet recipe, without its heading. */
export const APPLET_RECIPE = `An applet is a small screen in the Parachute app, and it is **one record** in the vault. You make it with
\`create-record\` and change it with \`update-record\`. There is no build step: the app reads the record, shows the
person a card with what it asks for, and runs it after they tap **Allow**. You can't allow it for them.

## The record

| Part | What goes in it |
|---|---|
| \`path\` | \`Applets/<Name>\` |
| \`extension\` | \`"tsx"\`. Without it the record is a markdown note and never runs. |
| \`tags\` | \`["applet"]\`: the tag is what makes it an applet |
| \`fields.applet\` | the manifest: its id, its name and the folders it may use |
| \`body\` | the code: one TSX module whose default export is a React component |

## The manifest (\`fields.applet\`)

\`\`\`json
{
  "contract": 2,
  "id": "tasks",
  "name": "Tasks",
  "glyph": "✓",
  "note": "what's open, a tap to tick one done",
  "access": [{ "vault": "here", "allow": [{ "path": "Tasks/", "verbs": ["read", "update"] }] }]
}
\`\`\`

- \`contract\` is always \`2\`. \`id\` is short kebab-case (\`a-z\`, \`0-9\`, \`-\`), unique in the vault. \`name\` is one
  line, 40 characters at most. \`glyph\` (one character) and \`note\` (120 characters at most) are optional.
- \`access\` is what it may touch: one entry, \`vault\` always \`"here"\`, and up to 8 folders (each ends in \`/\`) with
  any of \`read\`, \`create\`, \`update\`. There is no \`delete\`. Ask for the least that works: every line is on the
  card the person reads. An applet that uses no folder leaves \`access\` out.
- The only other keys are \`screens\`, \`search\` and \`reach\` (in the full guide, under "More"). **Any key the app doesn't know
  refuses the whole applet**: no \`description\`, \`version\`, \`permissions\` or \`icon\`.

## The code (\`body\`)

- Import only from \`"react"\` and \`"parachute"\` (the app's kit). No npm packages, no other files, no \`fetch\`, no
  \`localStorage\`: the frame has no network and no storage of its own.
- Start with \`ready()\`, then read: \`vault.queryRecords({ pathPrefix: "Tasks/", includeFields: true })\` gives
  \`[{ id, path, updatedAt, tags, fields }]\`, 50 a page (\`offset\` for more; \`includeBody: true\` for the text).
  \`vault.getRecord(idOrPath)\` gives one, with its body.
- Write with \`vault.createRecord({ path, body, types?, tags?, fields? })\` and
  \`vault.updateRecord(id, { if_updated_at: record.updatedAt, fields?, body? })\`. \`if_updated_at\` is required. A
  rejection with \`status: 409\` means it changed elsewhere: read again.
- A record the applet adds gets its type from \`fields.opens\` (under "More"), not from the write: \`types\` or \`tags\`
  that \`opens\` doesn't name for that folder are refused (\`status: 403\`), so leave them out or name them there.
- A record's name is the last part of its \`path\`; there is no \`title\`.
- An applet never deletes, never changes another applet or any code record, and reaches nothing outside its folders.

## The parts (from \`"parachute"\`)

Draw with these; they follow the person's theme, so the applet looks like the rest of the app. Don't restyle them,
and don't write a raw \`<input>\` or \`<button>\` where one fits. Your own CSS is only for what no part draws.

| Part | Props |
|---|---|
| \`<Page title onRefresh>\` | the screen. \`onRefresh\` is your load function: pull down to read again |
| \`<List label rows />\` | a row is \`{ key, title, meta?, aside?, glyph?, check?, onPress? }\`: \`meta\` a line under the title, \`aside\` a word at the right, \`check: false\` an empty circle to tick and \`true\` a tick. A row with \`onPress\` is a button |
| \`<Field label placeholder? action onAction />\` | one line to write on, with its button: \`onAction(text)\` on the button or Enter. It clears itself after |
| \`<Button kind? onClick>\` | \`kind="primary"\` for the one main action. It takes \`onClick\`, not \`onPress\` |
| \`<Empty>\`, \`<Loading>\`, \`<Problem error onRetry>\` | nothing yet, reading, and what went wrong with Try again |
| \`<Card title>\`, \`<Tabs label tabs current onChange />\` | a block apart; places to switch between (\`tabs: [{ key, label }]\`) |
| \`toast(text, { error? })\` | a short word after an action |
| \`when.short(t)\`, \`when.day(t)\`, \`when.full(t)\` | every date and time. Never format one yourself |

A part or prop that isn't in this table: read the full guide (under "More") before you use it; don't guess.

## A whole one

\`\`\`json
create-record ${JSON.stringify({ ...APPLET_EXAMPLE, body: "<the code below, as one string>" }, null, 2)}
\`\`\`

\`\`\`tsx
${APPLET_EXAMPLE_CODE}\`\`\`

## After you write it

1. Read the reply. A \`warnings\` entry with code \`applet_manifest\` means the app won't run it as written; it says
   why. Fix it before you tell the person it is ready.
2. Tell the person: it is in their Parachute app's list of applets; the first time they open it a card says what it
   asks for (here: *Read, add and change notes in Tasks/*), and it runs once they tap Allow. Give them the reply's
   \`link\`: it opens the applet in their Parachute app. (No \`link\`: this Parachute has no web app; say its name.)
3. If the code doesn't compile or throws while starting, the app shows them one line saying why. Ask them for it.

## Changing one

1. Find it: \`query-records { tag: "applet", include_fields: true }\`. Read it:
   \`query-records { id: "<its id>", include_body: true }\`, or only the part you need: \`{ id, find: "<a name>" }\`
   lists the lines holding it and \`{ id, lines: { from, to } }\` reads them, numbered. Change the code that is there;
   don't start over.
2. The code: \`update-record { id, if_updated_at: <its updatedAt>, body_edit: [{ old_text, new_text }, …] }\` for small
   changes (several in one call; \`{ from, to, text }\` replaces those lines; the reply shows the changed lines), or
   \`body\` for the whole file.
3. The manifest: \`fields\` merge one level deep, so send the **whole** \`applet\` object every time:
   \`fields: { applet: { …all of it… } }\`. A key you leave out is gone, and the applet with it.
4. Tell the person what changed, and that the app will show its card again before the new version runs: changed
   code, or a new ask, always needs their Allow. Say so when a change widens \`access\`. Give them the reply's
   \`link\` again.

Leave alone what isn't yours to change: the person's approvals (\`Parachute/Approvals/\`), their bundles
(\`Parachute/Bundles/\`) unless they ask for a pin or a home, and other applets.

## More

- \`fields.opens: [{ "type": "task", "path": "Tasks/" }]\`: records the applet adds in that folder get that type, and
  one tapped elsewhere in the app opens in this applet. The card says both.
- Asks of the app (\`fields.app\`: \`open\`, \`links\`, \`save\`, \`attach\`, \`storage\`), several screens, search,
  voice notes, saved state and every part of the kit are in the app's own guide:
  https://github.com/ParachuteComputer/parachute/blob/main/docs/WRITE-AN-APPLET.md
`;
