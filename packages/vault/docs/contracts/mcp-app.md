# A vault's applets as an MCP App (T-476)

Approved by Aaron 11-24 (inclaude proposal: "applets stay sealed and approved exactly as in our app"; "one tile per
applet"; "the view ships as a versioned package"). Code: `src/mcp-app.ts`, `src/applet-approvals.ts`; hub
`src/api-approval-keys.ts`. Contract: `contracts/suites/mcp/app.test.ts`. The view: `@openparachute/applet-host`
(ParachuteComputer/parachute `packages/applet-host`), kept here in `src/applet-host/`.

## What a host sees on the vault door (`/vault/<name>/mcp`)

- `initialize` (2025) advertises `resources` beside `tools`; on 2026-07-28 `server/discover` already has `resources`
  for the Skills extension's files.
- For each applet the person approved by code hash, one tool. The approval's hash covers the code, not the record's
  fields, which anyone who can write the vault may change: so the description names the applet by its manifest id,
  the name is only the title (one line, 60 characters), and the manifest's `note` isn't sent:

  ```json
  { "name": "open-people", "title": "People",
    "description": "Open the Parachute applet \"people\" in the home vault as an interactive view. It reads and writes …",
    "inputSchema": { "type": "object", "properties": {} },
    "annotations": { "readOnlyHint": true, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false },
    "_meta": { "ui": { "resourceUri": "ui://parachute/applet/people" }, "ui/resourceUri": "ui://parachute/applet/people",
               "openai/ui": { "entrypoints": [{ "type": "global" }] } } }
  ```

  Calling it answers one line for the model (`Opened the applet "people" from the home vault.`: by id, as the description) and `structuredContent
  {vault, applet: {id}}` for the view (no name: some hosts show `structuredContent` to the model too). A name for an applet that isn't offered is `unknown_tool`.
- `resources/list` names each `ui://parachute/applet/<id>`; `resources/read` answers it as `text/html;profile=mcp-app`
  (`_meta.ui.prefersBorder: false`, no CSP domains: the view loads nothing from elsewhere), the view with the applet in
  it: `<script type="application/json" id="parachute-applet">{v: 1, vault, record: {id, path, extension, tags,
  fields}, code, approval: {code, scope, subject, vaults?, at, device?}}</script>`. A folder applet (below) goes as
  `{v: 2, …, code, files: [{id, extension, code}], approval}`: v1 with its own files, each as its record holds it
  (`id` `./shelf` or `./styles.css`, `extension` `tsx`, `jsx` or `css`), in the order the app reads them; the view
  checks the hash over all of them again. An applet not offered: a JSON-RPC `-32602 No resource`.

Everything is read through the door's own `query-records`, so it is what the caller's key may read. A caller with no
approved applets sees the door as before, plus (2025) the `resources` capability with an empty list; on 2026-07-28
`resources/list` holds only the skills' files.

## Which applets are offered

An applet record (type `parachute/applet`, a `.tsx`, `.jsx` or `.html` note with flat fields `slug`, `name`, …) is
offered when the newest approval for it that counts approves its code as it is now. An approval is a kind 30479 Nostr
event under `fields.event` of a record of type `parachute/approval` (`fields.subject` is `<host>|<vault>|<record id>`,
one record per subject) in this vault (the app writes them at
`Parachute/Approvals/<host>/<vault>/<record id>`). It counts when:

- its id is its hash and its signature holds;
- its signer is one of the keys the hub linked to the token's subject (`GET /api/approval-keys`, below), never a key
  named in a record: anyone who can write the vault can sign an event;
- its subject names this hub (an origin the vault takes tokens from), this vault, this record and this applet, and its
  `d` tag says the same;
- it isn't dated more than ten minutes ahead, nor past its year.

The newest that counts decides (a taking back wins a tie); it must approve, with `code` equal to `<kind>:<sha256 of the
code>` (HTML: the bare hash), the app's `codeHash`. Not offered: code changed since, an applet nobody approved, one
approved by another key, one taken back, one that imports components (their code is in other records).

A **folder applet** (the app's level 13: a TSX or JSX main record that imports `./name` or `./name.css`) is read as the
app reads it (`resolveImports.ts` `readFiles`): each file it, or one of its files, imports, from the records directly in
`<its path>/` that aren't tagged applet or component; a TSX or JSX record for `./name`, a CSS one for `./name.css`. Its
code hash is the app's `compositeHash`: `<kind>:` and the sha256 of its code, `\n\0imports\n` and each
`<import>=<file's hash>` sorted, a file's hash being `codeHash` of its module (CSS as a module that adds its sheet). So a
change to any file is changed code. Not offered: a missing file, one of the wrong kind, a file that imports a
component, an import that isn't a plain `./name` (`../`, a deeper path), more than 24 files, or a folder of 200 records
or more.

The asks' hash (`scope`) is computed from what a device reads into the record, with the app's own code: the view
checks it (it runs the app's `readApplet` and `asksOf` on the record and the approval's subject and pick) and refuses
an applet whose fields changed since it was approved, so widening an approved applet's folders asks again, as in the
app. The payload carries the approval's `scope`, `subject` and pick for that. An applet whose page embeds others isn't
run there (its asks name where the embeds come from, which a view can't resolve).

Known gaps, as the app's design names them for a new device: a door keeps no state, so there is no floor (deleting the
newest approval brings back an older one for the same code), and approvals are read up to 2,000 records.

Both MCP eras serve the applets the same way: a 2025 connection (the reference host's) and a 2026-07-28 one
(`src/mcp-modern.ts`), where the `ui://` views sit beside the Skills extension's files. claude.ai connects on
2026-07-28 and declares MCP Apps there in every request's `_meta` (`io.modelcontextprotocol/ui`, 11-25). Neither era
gates the applets on that declaration: a client that can't show a view still gets the open tool's one line.

## `GET /api/approval-keys` (hub)

Bearer: any access token the hub signed and hasn't revoked, with a `sub`. Answers `{keys: ["<64-hex>", …]}` (that
subject's linked keys, `no-store`); 401 without a valid token. The vault asks its local hub (as it fetches the JWKS),
forwarding the caller's own bearer when it is a hub token (never a vault key), and keeps the answer a minute per bearer. A token with no subject, or a hub that
doesn't answer, approves nothing.

## The view

The kept build is served only when its sha256 matches `src/applet-host/applet-host.json`. `PARACHUTE_APPLET_HOST_HTML`
names another build (a plain `.html`, re-read when it changes) for working on the view. Cloud doesn't serve it yet.
