# Jobs on a box: `parachute jobs run`

An applet leaves work as a `job` record: "make this word's sound", "summarize this book". `parachute jobs run`
takes one kind of job as soon as it appears, runs your own command on it, and saves what the command made on the
record the job is for. The command is yours: a call to a model with your key, a script, a local program. The record
shape and the rules are in the app's [docs/design/JOBS.md](https://github.com/ParachuteComputer/parachute/blob/next/docs/design/JOBS.md).

```sh
parachute jobs run --hub http://127.0.0.1:1939 --vault languages --token-file ~/.config/parachute/word-sound.key \
  --kind word-sound --folder Jobs/Languages/ --reach Words/ -- ~/bin/word-sound
```

- **Woken by the change feed.** It holds the vault's live query (a WebSocket at `/api/subscribe`) open for
  `kind: word-sound` jobs in that folder. A job is taken within a second of being written. There is no timer: the
  only one it sets is for a retry's wait or a lost runner's lease. On each reconnect the feed's snapshot hands it
  whatever it missed.
- **One taker.** It claims a job by writing `status: working`, `by`, `taken` and its lease's end (`until`) on the
  version it read (`if_updated_at`). Run two runners on one folder and each job still runs once: the second write gets
  409 and that runner leaves the job.
- **The command is never handed the key.** It gets `{"job": {...}, "target": {...}}` on stdin and a folder of its own in
  `$JOB_OUT`, and prints one JSON object:

  ```json
  {"files": [{"file": "perro.mp3", "type": "audio/mpeg", "field": "sound"}], "fields": {"gloss": "dog"},
   "create": {"path": "Summaries/Walden", "body": "…", "types": ["summary"], "fields": {"of": "Books/Walden"}},
   "note": "what happened"}
  ```

  Every key is optional. The runner attaches the files to the record the job names (`target`) and sets each `field` to
  the file's address. It merges `fields` onto that record and creates the `create` record. The record must be inside
  a `--reach` folder, and so must a created one. A sound is attached with `transcribe: false`.
- **Not a sandbox.** The command runs as the same user as the runner, so code it runs could read what that user can
  (the key file among it). The runner keeps the key and every `PARACHUTE_*` setting out of its environment and
  checks everything it prints. That bounds what a model's answer can do. For a command you don't trust, run it as
  another user (`sudo -u`, a container) inside your command. A timeout ends the command's whole process group.
- **Running one again.** To have a finished job run again, set it back to `waiting` and clear `result`: a job
  whose `result` already names the record its command makes is taken as having made it.
- **Failures.** A nonzero exit, a timeout (`--timeout`, default 300 s) or output it refuses is a failed try. The job
  goes back to `waiting` with `after` set (`--retry-after`, 30 s, then four times longer each try) and the reason in
  `note`. After `--attempts` tries (default 3) it is `failed`. A refusal that trying again won't change (a 4xx) fails it at
  once. A job left `working` by a runner that died is taken again once its `until` has passed (`--lease`, default
  600 s). A job whose takers were lost `--attempts` times is failed rather than run again.

## The key

Give the runner a key that can only touch the types its jobs touch. The hub enforces that:

```sh
parachute auth mint-token --scope vault:languages:write --permissions '{"scoped_tags":["job","word"]}' --json
```

Keep the token in a 0600 file and name it with `--token-file`, never as an argument. `--folder` and `--reach` are the
runner's own bound inside the key: a job whose `target` names a record outside `--reach` is failed without running the
command.

## Run it as a service

A user unit that starts it at login and again if it stops (`~/.config/systemd/user/word-sound.service`):

```ini
[Unit]
Description=Parachute word-sound jobs

[Service]
ExecStart=%h/.local/share/parachute-core/bin/parachute jobs run --hub http://127.0.0.1:1939 --vault languages \
  --token-file %h/.config/parachute/word-sound.key --kind word-sound --folder Jobs/Languages/ --reach Words/ \
  -- %h/bin/word-sound
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
```

## Wake only

`--wake` runs the command once for each waiting job, with `{id}` in its arguments replaced by the job's id. It
doesn't claim the job or write anything itself. That is for typed code that claims the job and writes many records
with a key of its own, as Library's book importer does:

```sh
parachute jobs run … --kind import-book --folder Jobs/Library/ --wake -- python3 -I import_book.py --job {id} --vault library --token-file F
```
