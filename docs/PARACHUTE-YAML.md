# parachute.yaml: one settings file for the home (0.9.3)

`$PARACHUTE_HOME/parachute.yaml` (default `~/.parachute/parachute.yaml`) holds settings that used to be spread over
environment variables and per-vault files. It is optional: with no file, every setting comes from where it always did.

```yaml
# Settings for this home. Comments are kept when `parachute config set` edits the file.
server:
  port: 1939                      # the hub's port (env PORT)
  bind: 127.0.0.1                 # the address the hub listens on (env PARACHUTE_BIND_HOST)
  origin: https://hub.example.com # the issuer the hub signs tokens with (env PARACHUTE_HUB_ORIGIN)
  app_origin: https://app.example.com  # where the Parachute app is, for the links an AI hands out (env PARACHUTE_APP_ORIGIN)
  accepted_issuers:               # older issuers that stay valid (env PARACHUTE_HUB_ORIGINS, comma-separated)
    - https://old-hub.example.com
vaults:
  notes:
    description: "What this vault is for."  # beats `description` in vault/data/notes/vault.yaml
backup:                           # the home's nightly backup (docs/BACKUPS.md)
  schedule: "03:00"               # or "off" (env PARACHUTE_BACKUP_SCHEDULE)
  dir: /mnt/second-disk/parachute # default: <home>-backups beside the home; must exist (env PARACHUTE_BACKUP_DIR)
  post_hook: restic backup "$1"   # run after each backup with the snapshot's path (env PARACHUTE_BACKUP_POST_HOOK)
  encrypt_to: age1…               # encrypt every backup to this age public key; off by default (env PARACHUTE_BACKUP_ENCRYPT_TO)
```

## Which value wins

1. an environment variable (`PORT`, `PARACHUTE_BIND_HOST`, `PARACHUTE_HUB_ORIGIN`, `PARACHUTE_APP_ORIGIN`, `PARACHUTE_HUB_ORIGINS`,
   `PARACHUTE_BACKUP_SCHEDULE`, `PARACHUTE_BACKUP_DIR`, `PARACHUTE_BACKUP_POST_HOOK`);
2. `parachute.yaml`;
3. the old file (`vault.yaml`'s `description`);
4. the default (port 1939, bind 127.0.0.1, backups daily at 03:00 beside the home, nothing for the others).

The `backup.*` settings are read each time a backup runs, so a running server sees an edit without a restart. The
others take effect at the next start.

One exception: for the hub's own issuer, an origin set on the admin page (`hub_settings.hub_origin`) wins over both the env var and the file. Tokens minted by CLI commands use the env var, then the file. `config get server.origin` does not read the admin page's value.

`parachute config get` says which one is in force:

```
$ PORT=1939 parachute config get server.port
server.port = 1939 (env PORT, overrides parachute.yaml 47000)
```

## Where the Parachute app is (`server.app_origin`)

After an AI creates or changes a record or an applet, its reply carries a link that opens it in the person's Parachute
app: `<app>/v/<vault>/n/<id>` for a record, `<app>/v/<vault>/a/<id>` for an applet. `<app>` is this setting.

- Not set: the hub's own origin, when the hub serves the Parachute app at its front page (`parachute serve`, with the
  vault in the same process; a vault started on its own has only this setting). Otherwise there is no web app,
  replies carry no link, and the AI gives the record's path instead.
- An origin (`https://…`, or `http://127.0.0.1:<port>` on the box itself): the app is served there.
- `none`: no links, whatever the hub serves.

Most boxes never set it. Parachute Cloud needs nothing: its app is at my.parachute.computer.

## Commands

- `parachute config get [key]`: the value in force and where it came from; with no key, every setting.
- `parachute config set <key> <value>`: write it. Lists take commas: `config set server.accepted_issuers https://a.example,https://b.example`.
- `parachute config unset <key>`: remove it (and any parent key it leaves empty).

Writes are atomic and the file is mode 0600. Only the edited key's own line changes; other lines and comments stay (a
comment at the end of the edited line goes). An unknown key is refused with the nearest known name. A file that is not
valid YAML stops `parachute serve` with `parachute.yaml: line N: …`; other commands say so and go on without it.

## The format

A small YAML subset: nested maps by indentation (spaces), `key: value`, `- item` lists (indented under their key) or
`[a, b]`, plain, `"double"` or `'single'` quoted text, `|` block text, and `#` comments. Anchors, folded text (`>`) and
tabs are errors, and so is a dotted key (`server.port: 1`): nest it. A misspelt key under `server`, `backup` or a vault (`prot:`) is ignored with a warning naming the nearest setting; other unknown keys are left alone silently.

## Not in the file yet

`config.yaml`, `vault/.env`, hub settings in `hub.db`, `VAULT_BIND`, and the rest of `vault.yaml` (`private_tags`,
`published_tag`, `transcription`, `history`) stay where they are; `parachute changes` lists each as planned. A hub origin
set from the admin page (`hub_settings`) is not read by `parachute config get` yet. A host-managed home
(`serve --embedded`, and the vault it starts) takes its settings from the host's flags and environment, not from this file.
