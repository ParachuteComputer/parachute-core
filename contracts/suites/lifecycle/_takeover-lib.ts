// A person's machine, for identity.test.ts and takeover.test.ts: a throwaway user HOME with the old (0.7) programs
// installed globally the way `bun add -g` lays them out, a fake `systemctl` that knows the old units, a stock home
// made by those old programs, and a network of its own.
//
// Why each piece:
//   - The old programs are the stock 0.7 build (candidate-lib oldStockDir(), hash-checked),
//     not the candidate: once the candidate is v0.8 its folder holds core, and the point is old next to new.
//     Today the candidate *is* that build, so this is the brief's "copy the candidate's own lib/hub and lib/vault".
//   - The layout copies what bun did on uni (read-only look, 10-27): ~/.bun/bin/parachute is a relative symlink to
//     ../install/global/node_modules/@openparachute/hub/src/cli.ts, parachute-vault likewise to vault/src/cli.ts,
//     and ~/.bun/install/global/package.json lists both. BUN_INSTALL points at it, so a `bun add -g` by anything
//     under test would land in the tree we hash.
//   - systemd user units are outside our control, so `systemctl` is a shell script first on PATH that answers from
//     a state folder and logs every call (faking an external system; no Parachute code is faked).
//   - Today's hub always puts its vault child on port 1940 (hub src/commands/serve-boot.ts:104), and the suite's own
//     box already holds 1940 in the sandbox. So each machine gets its own network namespace (a holder process), and
//     everything on the machine runs in it via nsenter. A two-hop bridge (TCP in the sandbox → a unix socket → TCP
//     in the machine, same port number on both sides) lets the contracts call the machine's hub at the same origin
//     the hub thinks it has, through lib.ts's rest() and the guard. No packet leaves loopback.
import { createHash, randomBytes } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, connect, type Server } from "node:net";
import { Database } from "bun:sqlite";
import { dirname, join, relative, resolve } from "node:path";
import { candidateEnv, loadCandidate, oldStockWant, treeHash, type CandidateInfo } from "../../harness/candidate.ts";
import { allowOrigins, candidate, freePort, oldStockDir, newHome, safeFetch, until } from "../candidate-lib.ts";
import { must, rest } from "../lib.ts";

export { must, treeHash };

// ── the old programs ─────────────────────────────────────────────────────────────────────────────────────────

export interface OldStock {
  dir: string;
  hubVersion: string;
  vaultVersion: string;
}

let oldStockCache: OldStock | null = null;

/** The stock 0.7 build the old global install is copied from, checked against its own CANDIDATE.json hash. */
export async function oldStock(): Promise<OldStock> {
  if (oldStockCache) return oldStockCache;
  const dir = oldStockDir();
  const { manifest } = await loadCandidate(dir, oldStockWant());
  must(manifest.profile === "stock-0.7", `setup: ${dir} is not a stock 0.7 build (profile ${manifest.profile})`);
  const pkg = (p: string) => JSON.parse(readFileSync(join(dir, "lib", p, "package.json"), "utf8"));
  const hub = pkg("hub");
  const vault = pkg("vault");
  must(hub.name === "@openparachute/hub" && vault.name === "@openparachute/vault", "setup: stock lib/hub or lib/vault has an unexpected package name");
  oldStockCache = { dir, hubVersion: hub.version, vaultVersion: vault.version };
  return oldStockCache;
}

/** Lay out `bun add -g @openparachute/hub @openparachute/vault` under `user`, from the stock build. */
async function layOldGlobalInstall(user: string, stock: OldStock): Promise<void> {
  const global = join(user, ".bun", "install", "global");
  const scope = join(global, "node_modules", "@openparachute");
  mkdirSync(scope, { recursive: true });
  mkdirSync(join(user, ".bun", "bin"), { recursive: true });
  for (const p of ["hub", "vault"]) {
    const cp = Bun.spawnSync(["cp", "-a", join(stock.dir, "lib", p), join(scope, p)], { stderr: "pipe" });
    must(cp.exitCode === 0, `setup: copying lib/${p} into the fake global install failed: ${cp.stderr.toString()}`);
  }
  writeFileSync(
    join(global, "package.json"),
    JSON.stringify({ dependencies: { "@openparachute/hub": `^${stock.hubVersion}`, "@openparachute/vault": `^${stock.vaultVersion}` } }, null, 2) + "\n",
  );
  symlinkSync(process.execPath, join(user, ".bun", "bin", "bun"));
  symlinkSync("../install/global/node_modules/@openparachute/hub/src/cli.ts", join(user, ".bun", "bin", "parachute"));
  symlinkSync("../install/global/node_modules/@openparachute/vault/src/cli.ts", join(user, ".bun", "bin", "parachute-vault"));
}

// ── the fake systemctl ───────────────────────────────────────────────────────────────────────────────────────

export interface UnitState {
  active: boolean;
  enabled: boolean;
}

const FAKE_SYSTEMCTL = `#!/bin/sh
# Fake systemctl for the contracts (an outside system). Answers from STATE/<unit>.active and STATE/<unit>.enabled,
# changes them on start/stop/enable/disable (with --now), and logs every call to STATE/calls.log.
# - Every unit with a file in UNITS is run for real when started: its ExecStart= (%h expanded) with its
#   Environment= (the unit file, then its UNITS/<unit>.d/*.conf drop-ins), then its EnvironmentFile=s sourced, in a
#   clean environment and a session of its own (no terminal's hang-up reaches it), as STATE/<unit>.pid; stop ends
#   it; is-active says "failed" once its process is gone; show names its MainPID. The seeded old units start that
#   way too (the stock home starts the ones seeded as running).
# - A start (start, restart, enable --now) checks the unit's AssertPathExists= lines first (the unit file, then its
#   drop-ins, as loaded at the last daemon-reload: a drop-in written or removed since counts only after one), as
#   systemd does: one that fails refuses the start ("Assertion failed on job for <unit>.", exit 1) and changes
#   nothing. A path with a leading ! asserts it is absent.
# - show prints a unit file's Environment= lines (systemd prints the assignments it would pass); show-environment
#   prints the environment every unit starts from (the manager's).
STATE=__STATE__
UNITS=__UNITS__
# A unit gets the user manager's PATH, never the PATH of whoever called systemctl (a takeover's own bin/ is first on
# its PATH; an old hub started with it would start core's parachute-vault as its vault child).
MANAGER_PATH=__PATH__
echo "$*" >> "$STATE/calls.log"
verb=""; now=""; units=""; props=""
while [ $# -gt 0 ]; do
  case "$1" in
    --now) now=1 ;;
    -p|--property) shift; props="$props,$1" ;;
    --property=*) props="$props,\${1#--property=}" ;;
    -*) ;;
    *) if [ -z "$verb" ]; then verb="$1"; else u="$1"; case "$u" in *.service) ;; *) u="$u.service" ;; esac; units="$units $u"; fi ;;
  esac
  shift
done
seeded() { [ -f "$STATE/$1.seeded" ]; }
known() { seeded "$1" || [ -f "$UNITS/$1" ]; }
alive() { [ -f "$STATE/$1.pid" ] && kill -0 "$(cat "$STATE/$1.pid")" 2>/dev/null; }
st() {
  if [ "$2" = active ] && [ -f "$STATE/$1.pid" ] && ! alive "$1"; then echo failed; return; fi
  if [ -f "$STATE/$1.$2" ]; then cat "$STATE/$1.$2"; elif [ "$2" = active ]; then echo inactive; else echo disabled; fi
}
run_unit() {
  alive "$1" && return 0
  f="$UNITS/$1"
  [ -f "$f" ] || return 0
  all="$f"; for d in "$UNITS/$1.d"/*.conf; do [ -f "$d" ] && all="$all $d"; done
  cmd=$(sed -n 's/^ExecStart=//p' "$f" | head -1 | sed "s#%h#$HOME#g; s/%%/%/g")
  (
    exec 0</dev/null >>"$STATE/$1.log" 2>&1
    envs=$(cat $all | sed -n 's/^Environment=//p' | sed "s#%h#$HOME#g; s/%%/%/g")
    exec setsid env -i HOME="$HOME" PATH="$MANAGER_PATH" LANG=C.UTF-8 TMPDIR="$TMPDIR" sh -c "
      $(echo "$envs" | while IFS= read -r l; do [ -n "$l" ] && echo "export $l"; done)
      $(cat $all | sed -n 's/^EnvironmentFile=//p' | sed 's/^-//' | while IFS= read -r ef; do echo "[ -f '$ef' ] && set -a && . '$ef' && set +a"; done)
      exec $cmd"
  ) &
  echo $! > "$STATE/$1.pid"
}
load_asserts() {
  for f in "$UNITS"/*.service; do
    [ -f "$f" ] || continue
    u=$(basename "$f"); all="$f"; for d in "$UNITS/$u.d"/*.conf; do [ -f "$d" ] && all="$all $d"; done
    cat $all | sed -n 's/^AssertPathExists=//p' > "$STATE/$u.asserts"
  done
}
asserts_ok() {
  [ -f "$STATE/$1.asserts" ] || return 0
  for a in $(cat "$STATE/$1.asserts"); do
    case "$a" in "!"*) [ -e "\${a#!}" ] && return 1 ;; *) [ -e "$a" ] || return 1 ;; esac
  done
  return 0
}
refuse() { echo "Assertion failed on job for $1." >&2; exit 1; }
# Stop the unit's processes, all of them, as systemd stops a unit's cgroup: its main process, its process group (it
# runs in a session of its own) and every descendant (a supervisor may start children in groups of their own).
descendants() { for c in $(ps -o pid= --ppid "$1" 2>/dev/null); do echo "$c"; descendants "$c"; done; }
stop_unit() {
  [ -f "$STATE/$1.pid" ] || return 0
  pid=$(cat "$STATE/$1.pid")
  all="$pid $(descendants "$pid")"
  kill -TERM -- "-$pid" 2>/dev/null; for q in $all; do kill -TERM "$q" 2>/dev/null; done
  i=0; while [ $i -lt 150 ]; do left=""; for q in $all; do kill -0 "$q" 2>/dev/null && left="$left $q"; done; [ -z "$left" ] && break; sleep 0.1; i=$((i+1)); done
  for q in $all; do kill -KILL "$q" 2>/dev/null; done
  rm -f "$STATE/$1.pid"
}
code=0
case "$verb" in
  daemon-reload) load_asserts; exit 0 ;;
  show-environment)
    # As systemd prints it: a value with a space, a quote or a backslash in its $'…' form, those two escaped.
    q() { case "$1" in *" "*|*\\'*|*\\\\*) printf '%s%s%s' '$'"'" "$(printf '%s' "$1" | sed -e 's/[\\\\]/\\\\\\\\/g' -e "s/'/\\\\\\\\'/g")" "'" ;; *) printf '%s' "$1" ;; esac; }
    printf 'HOME=%s\nLANG=C.UTF-8\nPATH=%s\nTMPDIR=%s\n' "$(q "$HOME")" "$(q "$MANAGER_PATH")" "$(q "$TMPDIR")"; exit 0 ;;
  is-active) for u in $units; do if known "$u"; then s=$(st "$u" active); echo "$s"; [ "$s" = active ] || code=3; else echo inactive; code=3; fi; done; exit $code ;;
  is-enabled) for u in $units; do if known "$u"; then s=$(st "$u" enabled); echo "$s"; [ "$s" = enabled ] || code=1; else echo "Failed to get unit file state for $u: No such file or directory" >&2; code=1; fi; done; exit $code ;;
  start|stop|restart|enable|disable)
    for u in $units; do
      known "$u" || { echo "Unit $u not found." >&2; exit 5; }
      case "$verb" in
        start) asserts_ok "$u" || refuse "$u"; echo active > "$STATE/$u.active"; run_unit "$u" ;;
        restart) asserts_ok "$u" || refuse "$u"; stop_unit "$u"; echo active > "$STATE/$u.active"; run_unit "$u" ;;
        stop) stop_unit "$u"; echo inactive > "$STATE/$u.active" ;;
        enable) echo enabled > "$STATE/$u.enabled"; if [ -n "$now" ]; then asserts_ok "$u" || refuse "$u"; echo active > "$STATE/$u.active"; run_unit "$u"; fi ;;
        disable) echo disabled > "$STATE/$u.enabled"; if [ -n "$now" ]; then stop_unit "$u"; echo inactive > "$STATE/$u.active"; fi ;;
      esac
    done; exit 0 ;;
  show)
    for u in $units; do
      if known "$u"; then a=$(st "$u" active); e=$(st "$u" enabled); l=loaded; else a=inactive; e=""; l=not-found; fi
      pid=0; alive "$u" && pid=$(cat "$STATE/$u.pid")
      # With -p, only the properties asked for (as systemd does); the fake knows these, and the rest are empty.
      p() { [ -z "$props" ] || case ",$props," in *",$1,"*) true ;; *) false ;; esac; }
      p Id && echo "Id=$u"; p LoadState && echo "LoadState=$l"; p ActiveState && echo "ActiveState=$a"
      p UnitFileState && echo "UnitFileState=$e"; p MainPID && echo "MainPID=$pid"
      for k in Also PropagatesStopTo RequiredBy BoundBy ConsistsOf UpheldBy; do p "$k" && [ -n "$props" ] && echo "$k="; done
      if [ -f "$UNITS/$u" ] && p FragmentPath; then echo "FragmentPath=$UNITS/$u"; fi
      if [ -f "$UNITS/$u" ] && p Environment; then echo "Environment=$(sed -n 's/^Environment=//p' "$UNITS/$u" | tr '\n' ' ' | sed 's/ $//')"; fi
      echo
    done; exit 0 ;;
  list-unit-files)
    for f in "$STATE"/*.enabled; do [ -f "$f" ] || continue; u=$(basename "$f" .enabled); echo "$u $(cat "$f")"; done; exit 0 ;;
  list-units)
    for f in "$STATE"/*.active; do [ -f "$f" ] || continue; u=$(basename "$f" .active); s=$(cat "$f"); [ "$s" = active ] && echo "$u loaded active running"; done; exit 0 ;;
  *) echo "fake systemctl: '$verb' is not supported by the contracts' fake" >&2; exit 1 ;;
esac
`;

function unitFileText(name: string, env: Record<string, string> = {}): string {
  const what = name.startsWith("parachute-vault") ? "parachute-vault serve" : "parachute serve";
  const lines = Object.entries(env).map(([k, v]) => `Environment=${k}=${v}\n`).join("");
  return `[Unit]\nDescription=Parachute (${name}, made-up unit for the contracts)\n\n[Service]\nExecStart=%h/.bun/bin/${what}\n${lines}Restart=on-failure\n\n[Install]\nWantedBy=default.target\n`;
}

// ── the machine ──────────────────────────────────────────────────────────────────────────────────────────────

export interface Ran {
  code: number;
  stdout: string;
  stderr: string;
}

export interface Proc {
  proc: ReturnType<typeof Bun.spawn>;
  log(): string;
  stop(signal?: NodeJS.Signals, ms?: number): Promise<number | null>;
}

export interface Machine {
  info: CandidateInfo;
  user: string; // the user's HOME
  home: string; // PARACHUTE_HOME
  bunDir: string; // ~/.bun
  npmPrefix: string; // NPM_CONFIG_PREFIX, an empty npm global prefix that must stay so
  unitDir: string; // ~/.config/systemd/user
  units: string[];
  /** The environment a person's shell gives: fake systemctl, ~/.bun/bin, Bun, the system. Never the candidate's bin. */
  env(extra?: Record<string, string>): Record<string, string>;
  /** Run a command on the machine (in its network) to completion. argv[0] is looked up on the machine's PATH. */
  run(argv: string[], opts?: { env?: Record<string, string>; timeoutMs?: number; stdin?: string }): Promise<Ran>;
  /** Start a long-running command on the machine, output to a log file. */
  spawn(argv: string[], opts?: { env?: Record<string, string> }): Proc;
  /** Make the machine's 127.0.0.1:<port> callable from the contracts at the same origin; returns the origin. */
  expose(port: number): Promise<string>;
  /** The fake systemctl's state for a unit, and every call it has had. */
  unit(name: string): UnitState;
  systemctlCalls(): string[];
  dispose(): Promise<void>;
}

export async function newMachine(
  label: string,
  opts: { oldInstall?: boolean; units?: Record<string, UnitState>; managerPathFirst?: (user: string) => string } = {},
): Promise<Machine> {
  const info = candidate();
  const stock = await oldStock();
  const home = newHome(label);
  const user = dirname(home);
  if (opts.oldInstall !== false) await layOldGlobalInstall(user, stock);
  else mkdirSync(join(user, ".bun", "bin"), { recursive: true });

  const npmPrefix = join(user, ".npm-global");
  mkdirSync(join(npmPrefix, "lib", "node_modules"), { recursive: true });
  mkdirSync(join(npmPrefix, "bin"), { recursive: true });

  const fakeBin = join(user, ".fake", "bin");
  const state = join(user, ".fake", "systemd");
  const unitDir = join(user, ".config", "systemd", "user");
  mkdirSync(fakeBin, { recursive: true });
  mkdirSync(state, { recursive: true });
  mkdirSync(unitDir, { recursive: true });
  // `managerPathFirst`: a folder the user manager's PATH (not the shell's) starts with.
  const managerPath = `${opts.managerPathFirst ? `${opts.managerPathFirst(user)}:` : ""}${fakeBin}:${join(user, ".bun", "bin")}:${info.runtimeDir}:/usr/local/bin:/usr/bin:/bin`;
  writeFileSync(
    join(fakeBin, "systemctl"),
    FAKE_SYSTEMCTL.replace("__STATE__", JSON.stringify(state)).replace("__UNITS__", JSON.stringify(unitDir)).replace("__PATH__", JSON.stringify(managerPath)),
    { mode: 0o755 },
  );
  writeFileSync(join(state, "calls.log"), "");
  const units = opts.units ?? {};
  for (const [name, s] of Object.entries(units)) {
    writeFileSync(join(unitDir, name), unitFileText(name));
    writeFileSync(join(state, `${name}.active`), s.active ? "active\n" : "inactive\n");
    writeFileSync(join(state, `${name}.seeded`), "");
    writeFileSync(join(state, `${name}.enabled`), s.enabled ? "enabled\n" : "disabled\n");
  }

  // The machine's own network: a holder process in a new network namespace with loopback up.
  const holder = Bun.spawn(["unshare", "--net", "--", "sh", "-c", "ip link set lo up && exec sleep 100000"], { stdout: "ignore", stderr: "pipe" });
  const netns = `/proc/${holder.pid}/ns/net`;
  must(await until(() => Bun.spawnSync(["nsenter", `--net=${netns}`, "--", "ip", "-o", "addr", "show", "lo"]).stdout.toString().includes("127.0.0.1"), 5000, 50), "setup: the machine's network did not come up");

  const PATH = `${fakeBin}:${join(user, ".bun", "bin")}:${info.runtimeDir}:/usr/local/bin:/usr/bin:/bin`;
  const env = (extra: Record<string, string> = {}) =>
    candidateEnv(info, home, { PATH, BUN_INSTALL: join(user, ".bun"), NPM_CONFIG_PREFIX: npmPrefix, EMBEDDINGS_ENABLED: "false", ...extra });
  const procs: Proc[] = [];
  const servers: Server[] = [];
  const nsenter = Bun.which("nsenter")!;
  const inNet = (argv: string[]) => [nsenter, `--net=${netns}`, "--", ...argv];

  const machine: Machine = {
    info,
    user,
    home,
    bunDir: join(user, ".bun"),
    npmPrefix,
    unitDir,
    units: Object.keys(units),
    env,
    async run(argv, o = {}) {
      const e = env(o.env);
      const p = Bun.spawn(inNet(argv), {
        env: e,
        cwd: user,
        stdin: o.stdin === undefined ? "ignore" : new Blob([o.stdin]),
        stdout: "pipe",
        stderr: "pipe",
      });
      const timer = setTimeout(() => p.kill("SIGKILL"), o.timeoutMs ?? 90_000);
      const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
      clearTimeout(timer);
      return { code, stdout, stderr };
    },
    spawn(argv, o = {}) {
      const logPath = join(user, `${argv.map((a) => a.split("/").pop()).join("-").slice(0, 40)}-${Date.now()}.log`);
      const proc = Bun.spawn(inNet(argv), { env: env(o.env), cwd: user, stdout: Bun.file(logPath), stderr: Bun.file(logPath) });
      const handle: Proc = {
        proc,
        log: () => (existsSync(logPath) ? readFileSync(logPath, "utf8").replace(/pvk_[A-Za-z0-9_-]+/g, "pvk_<redacted>") : ""),
        async stop(signal = "SIGTERM", ms = 15_000) {
          if (proc.exitCode !== null || proc.signalCode !== null) return proc.exitCode;
          proc.kill(signal);
          const done = await Promise.race([proc.exited.then(() => true), Bun.sleep(ms).then(() => false)]);
          if (!done) {
            proc.kill("SIGKILL");
            await proc.exited;
            return null;
          }
          return proc.exitCode;
        },
      };
      procs.push(handle);
      return handle;
    },
    async expose(port) {
      const sock = join(user, `.fake`, `net-${port}.sock`);
      // Inside the machine: unix socket → 127.0.0.1:<port>.
      const inner = `const net=require("node:net");net.createServer((c)=>{const t=net.connect(${port},"127.0.0.1");c.pipe(t);t.pipe(c);c.on("error",()=>t.destroy());t.on("error",()=>c.destroy());}).listen(${JSON.stringify(sock)});`;
      machine.spawn([process.execPath, "-e", inner]);
      must(await until(() => existsSync(sock), 5000, 50), "setup: the machine's bridge did not come up");
      // In the sandbox: 127.0.0.1:<port> → the unix socket.
      const outer = createServer((c) => {
        const t = connect(sock);
        c.pipe(t);
        t.pipe(c);
        c.on("error", () => t.destroy());
        t.on("error", () => c.destroy());
      });
      await new Promise<void>((ok, fail) => outer.once("error", fail).listen(port, "127.0.0.1", () => ok()));
      servers.push(outer);
      const origin = `http://127.0.0.1:${port}`;
      allowOrigins(origin);
      return origin;
    },
    unit(name) {
      return {
        active: readFileSync(join(state, `${name}.active`), "utf8").trim() === "active",
        enabled: readFileSync(join(state, `${name}.enabled`), "utf8").trim() === "enabled",
      };
    },
    systemctlCalls() {
      return readFileSync(join(state, "calls.log"), "utf8").split("\n").filter(Boolean);
    },
    async dispose() {
      // Units the fake systemctl started (parachute-core.service after a takeover).
      for (const f of readdirSync(state).filter((n) => n.endsWith(".pid"))) {
        try {
          process.kill(Number(readFileSync(join(state, f), "utf8")), "SIGKILL");
        } catch {}
      }
      // Agents the fake launchctl started (withLaunchd), each in a session of its own: the whole group.
      const agents = join(user, ".fake", "launchd");
      for (const f of existsSync(agents) ? readdirSync(agents).filter((n) => n.endsWith(".pid")) : []) {
        const pid = Number(readFileSync(join(agents, f), "utf8"));
        for (const target of [-pid, pid]) {
          try {
            process.kill(target, "SIGKILL");
          } catch {}
        }
      }
      for (const p of procs.reverse()) await p.stop("SIGTERM", 10_000);
      for (const s of servers) s.close();
      holder.kill("SIGKILL");
      await holder.exited;
      if (process.env.KEEP_MACHINES !== "1") rmSync(user, { recursive: true, force: true });
    },
  };
  return machine;
}

/** The units a box running 0.7 has: the hub running and enabled, a leftover vault unit off and disabled. */
export const OLD_UNITS: Record<string, UnitState> = {
  "parachute-hub.service": { active: true, enabled: true },
  "parachute-vault.service": { active: false, enabled: false },
};

// ── the stock home and the old box ───────────────────────────────────────────────────────────────────────────

export interface Note {
  id: string;
  path: string;
  content: string;
  updatedAt: string;
}

export interface StockHome {
  vaultName: string;
  port: number;
  origin: string;
  /** What the old box was started with; core gets the same port and origin, as a swapped ExecStart would. */
  serveEnv: Record<string, string>;
  writePass: string;
  /** A read pass the old hub minted before any takeover; it must still verify afterwards. */
  readPass: string;
  notes: Note[];
}

const MADE_UP = [
  { path: "garden/tomatoes", content: "Stake the tomatoes before the July heat. Try the yellow pear variety next year." },
  { path: "garden/compost", content: "Turn the compost every two weeks; it smells sweet when it is ready." },
  { path: "kitchen/bread", content: "Rye starter: feed at 1:5:5, bake when it doubles in six hours." },
];

/** Start the old `parachute serve` (from the user's PATH, i.e. the global install) on the home; waits for the vault. */
export async function startOldBox(m: Machine, s: Pick<StockHome, "vaultName" | "origin" | "serveEnv">): Promise<Proc> {
  const box = settling(m, m.spawn(["parachute", "serve"], { env: s.serveEnv }));
  await waitVault(s.origin, s.vaultName, box, "the old parachute serve");
  return box;
}

/**
 * The v0.8 that parachute-core.service runs after a takeover (the fake systemctl runs units the program installs):
 * waits until it serves the vault; `stop()` stops the unit, as `systemctl --user stop` would, and waits until nothing
 * holds the home's databases.
 */
export async function coreUnit(m: Machine, s: Pick<StockHome, "vaultName" | "origin">): Promise<{ stop(): Promise<void>; log(): string }> {
  return serving(m, s, "parachute-core.service");
}

/**
 * What `unit` runs (the fake systemctl runs it), once it serves the vault at the old origin; `stop()` stops the unit
 * as `systemctl --user stop` would and waits until nothing holds the home's databases.
 */
export async function serving(m: Machine, s: Pick<StockHome, "vaultName" | "origin">, unit: string): Promise<{ stop(): Promise<void>; log(): string }> {
  const file = join(m.user, ".fake", "systemd", `${unit}.log`);
  const log = () => (existsSync(file) ? readFileSync(file, "utf8").replace(/pvk_[A-Za-z0-9_-]+/g, "pvk_<redacted>") : "");
  const up = await until(async () => {
    const r = await safeFetch(`${s.origin}/vault/${s.vaultName}/mcp`);
    return r.status === 401 && (r.headers.get("www-authenticate") ?? "").includes(`/vault/${s.vaultName}/`);
  }, 60_000);
  must(up, `${unit} is not serving vault ${s.vaultName}:\n${log().slice(-2000)}`);
  return {
    log,
    async stop() {
      await m.run(["systemctl", "--user", "stop", unit]);
      await until(() => dbHolders(m.home).length === 0, 15_000, 100);
    },
  };
}

/** Start the candidate's `parachute-core serve` on the home, with the old box's port and origin. */
export async function startCore(m: Machine, s: Pick<StockHome, "vaultName" | "origin" | "serveEnv">): Promise<Proc> {
  const box = settling(m, m.spawn([requireCore(m.info), "serve"], { env: s.serveEnv }));
  await waitVault(s.origin, s.vaultName, box, "parachute-core serve");
  return box;
}

/**
 * Make `stop()` also wait until nothing holds the home's databases. Today's hub can exit before its vault child
 * does (seen 10-27: the child still held vault.db after the hub's exit), and these tests need a home that is
 * really at rest before the next step. Whether a stop leaves a child behind is lifecycle/shutdown's contract, not
 * this file's, so a leftover is waited for, then stopped.
 */
function settling(m: Machine, box: Proc): Proc {
  const stop = box.stop;
  box.stop = async (signal, ms) => {
    const code = await stop(signal, ms);
    if (!(await until(() => dbHolders(m.home).length === 0, 15_000, 100))) {
      for (const h of dbHolders(m.home)) process.kill(h.pid, "SIGTERM");
      if (!(await until(() => dbHolders(m.home).length === 0, 10_000, 100))) for (const h of dbHolders(m.home)) process.kill(h.pid, "SIGKILL");
    }
    return code;
  };
  return box;
}

async function waitVault(origin: string, vaultName: string, box: Proc, what: string): Promise<void> {
  const up = await until(async () => {
    if (box.proc.exitCode !== null) return true;
    const r = await safeFetch(`${origin}/vault/${vaultName}/mcp`);
    return r.status === 401 && (r.headers.get("www-authenticate") ?? "").includes(`/vault/${vaultName}/`);
  }, 60_000);
  must(up && box.proc.exitCode === null, `${what} did not come up serving vault ${vaultName} (exit ${box.proc.exitCode}):\n${box.log().slice(-2000)}`);
}

/**
 * Make a stock home the way a person did: `parachute-vault create`, then `parachute serve`, an operator pass from
 * the real CLI, a few made-up notes written over REST, then a clean stop. All with the old programs on PATH.
 */
export async function makeStockHome(m: Machine, opts: { unitEnv?: Record<string, string> } = {}): Promise<StockHome> {
  const vaultName = `old${randomBytes(3).toString("hex")}`;
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const base = { PORT: String(port), PARACHUTE_HUB_ORIGIN: origin };
  const create = await m.run(["parachute-vault", "create", vaultName, "--no-mirror", "--json"], { env: base });
  must(create.code === 0, `setup: old parachute-vault create failed (${create.code}): ${create.stderr.slice(-800)}`);
  // Today's CLI signs with the issuer from hub/run/hub.port (else :1939), and its vault child fetches keys from :1939
  // unless told (fix 1). The same workarounds the candidate box uses (harness/candidate.ts); a unit on uni sets them.
  mkdirSync(join(m.home, "hub", "run"), { recursive: true });
  writeFileSync(join(m.home, "hub", "run", "hub.port"), `${port}\n`);
  const serveEnv = {
    ...base,
    PARACHUTE_HUB_JWKS_ORIGIN: origin,
    PARACHUTE_BIND_HOST: "127.0.0.1",
    PARACHUTE_INITIAL_ADMIN_USERNAME: "owner",
    PARACHUTE_INITIAL_ADMIN_PASSWORD: `pw-${randomBytes(12).toString("hex")}`,
  };
  // The old units carry what the old box runs with, as an install's unit (or its drop-in) does; no password.
  // `opts.unitEnv` adds what a box's unit also has (a box's PATH and BUN_INSTALL).
  const unitEnv = { PORT: String(port), PARACHUTE_HUB_ORIGIN: origin, PARACHUTE_HUB_JWKS_ORIGIN: origin, PARACHUTE_BIND_HOST: "127.0.0.1", ...opts.unitEnv };
  for (const u of m.units) writeFileSync(join(m.unitDir, u), unitFileText(u, unitEnv));
  await m.expose(port);
  const box = await startOldBox(m, { vaultName, origin, serveEnv });
  try {
    const rot = await m.run(["parachute", "auth", "rotate-operator"], { env: base });
    must(rot.code === 0, `setup: old parachute auth rotate-operator failed (${rot.code}): ${rot.stderr.slice(-600)}`);
    const mint = async (levels: string[], label: string) => {
      const r = await m.run(["parachute", "auth", "mint-token", "--scope", levels.map((l) => `vault:${vaultName}:${l}`).join(" "), "--label", label], { env: base });
      const t = r.stdout.trim().split("\n").pop()!.trim();
      must(r.code === 0 && t.split(".").length === 3, `setup: old parachute auth mint-token failed (${r.code}): ${r.stderr.slice(-600)}`);
      return t;
    };
    const writePass = await mint(["read", "write"], "takeover-writer");
    const readPass = await mint(["read"], "takeover-reader");
    const api = rest(`${origin}/vault/${vaultName}`, writePass);
    const notes: Note[] = [];
    for (const n of MADE_UP) {
      const r = await api.post("/notes", { path: n.path, content: n.content, tags: ["made-up"] });
      must(r.status === 201, `setup: writing a note through the old box gave ${r.status}: ${JSON.stringify(r.body).slice(0, 300)}`);
      notes.push({ id: r.body.id, path: r.body.path, content: r.body.content, updatedAt: r.body.updatedAt });
    }
    return { vaultName, port, origin, serveEnv, writePass, readPass, notes };
  } finally {
    const code = await box.stop();
    must(code === 0 || code === 143, `setup: the old box did not stop cleanly (exit ${code}):\n${box.log().slice(-1500)}`);
    // The machine as a person has it: the units seeded as running run the old programs (the fake runs them).
    for (const u of m.units) {
      if (!m.unit(u).active) continue;
      const r = await m.run(["systemctl", "--user", "start", u]);
      must(r.code === 0, `setup: systemctl --user start ${u} exited ${r.code}: ${r.stderr}`);
      await serving(m, { vaultName, origin }, u);
    }
  }
}

/** Every note in the vault, read through the hub with `token`, sorted by path. */
export async function readNotes(origin: string, vaultName: string, token: string): Promise<{ status: number; notes: Note[] }> {
  const r = await rest(`${origin}/vault/${vaultName}`, token).get(`/notes?limit=500&include_content=true`);
  const list: any[] = Array.isArray(r.body) ? r.body : (r.body?.notes ?? []);
  const notes = list.map((n) => ({ id: n.id, path: n.path, content: n.content, updatedAt: n.updatedAt })).sort((a, b) => a.path.localeCompare(b.path));
  return { status: r.status, notes };
}

// ── core ─────────────────────────────────────────────────────────────────────────────────────────────────────

/** bin/parachute-core in the candidate, or a failure that names its absence (red today). */
export function requireCore(info: CandidateInfo): string {
  const p = join(info.dir, "bin", "parachute-core");
  must(existsSync(p), `no bin/parachute-core in the candidate (it ships ${readdirSync(join(info.dir, "bin")).map((b) => `bin/${b}`).join(", ")})`);
  return p;
}

/** Run `parachute-core <args>` on the machine. */
export function core(m: Machine, args: string[], env: Record<string, string> = {}): Promise<Ran> {
  return m.run([requireCore(m.info), ...args], { env });
}

/** Parse a --json reply, or fail saying what came back. */
export function json(r: Ran, what: string): any {
  try {
    return JSON.parse(r.stdout);
  } catch {
    throw new Error(`${what}: stdout is not JSON (exit ${r.code}): ${r.stdout.slice(0, 400)} ${r.stderr.slice(-400)}`);
  }
}

/**
 * The old global packages, as one string to compare: the tree of ~/.bun/install/global and what
 * ~/.bun/bin/parachute and parachute-vault are. Not the rest of ~/.bun: every Bun program, stock included, writes
 * Bun's transpiler cache to ~/.bun/install/cache when BUN_INSTALL is ~/.bun (seen on the stock build, 10-27).
 */
export async function oldInstallHash(m: Machine): Promise<string> {
  const bins = ["parachute", "parachute-vault"].map((b) => {
    const p = join(m.bunDir, "bin", b);
    if (!existsSync(p) && !isLink(p)) return `${b}: missing`;
    return isLink(p) ? `${b} -> ${readlinkSync(p)}` : `${b}: file ${createHash("sha256").update(readFileSync(p)).digest("hex")}`;
  });
  return `${await treeHash(join(m.bunDir, "install", "global"))} | ${bins.join(" | ")}`;
}

function isLink(p: string): boolean {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

// ── files, databases, processes ──────────────────────────────────────────────────────────────────────────────

/** sha256 of every regular file under `root`, by path relative to it. */
export function fileHashes(root: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (dir: string) => {
    for (const name of readdirSync(dir).sort()) {
      const abs = join(dir, name);
      const st = lstatSync(abs);
      if (st.isDirectory()) walk(abs);
      else if (st.isFile()) out.set(relative(root, abs), createHash("sha256").update(readFileSync(abs)).digest("hex"));
    }
  };
  walk(root);
  return out;
}

/** Every file named `name` under `root`. */
export function findFiles(root: string, name: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const n of readdirSync(dir)) {
      const abs = join(dir, n);
      const st = lstatSync(abs);
      if (st.isDirectory()) walk(abs);
      else if (n === name) out.push(abs);
    }
  };
  if (existsSync(root)) walk(root);
  return out.sort();
}

/**
 * The highest version in a SQLite file's schema_version table (vault and hub both keep one). Read from a copy, so
 * opening it can't create a -shm file or touch the home.
 */
export function schemaOf(db: string): number {
  const scratch = join(candidate().scratch, `schema-${randomBytes(4).toString("hex")}`);
  mkdirSync(scratch);
  try {
    for (const suffix of ["", "-wal"]) if (existsSync(db + suffix)) copyFileSync(db + suffix, join(scratch, `x.db${suffix}`));
    const d = new Database(join(scratch, "x.db"));
    const row = d.query("SELECT MAX(version) AS v FROM schema_version").get() as { v: number };
    d.close();
    return row.v;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** Processes holding any SQLite file (`*.db`, `-wal`, `-shm`) under `home`. */
export function dbHolders(home: string): { pid: number; cmd: string }[] {
  return holders((link) => link.startsWith(home + "/") && /\.db(-wal|-shm)?$/.test(link));
}

/** Processes (pid, command line) that have `file` open (a path, or a test on the open file's path). */
export function holders(file: string | ((link: string) => boolean)): { pid: number; cmd: string }[] {
  const match = typeof file === "string" ? (l: string) => l === file : file;
  const out: { pid: number; cmd: string }[] = [];
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    try {
      for (const fd of readdirSync(`/proc/${name}/fd`)) {
        let link = "";
        try {
          link = readlinkSync(`/proc/${name}/fd/${fd}`);
        } catch {
          continue;
        }
        if (match(link)) {
          out.push({ pid: Number(name), cmd: readFileSync(`/proc/${name}/cmdline`, "utf8").split("\0").join(" ").trim() });
          break;
        }
      }
    } catch {}
  }
  return out;
}

// ── the fake launchctl (macOS) ───────────────────────────────────────────────────────────────────────────────

/**
 * Fake launchctl for the contracts (an outside system, as the fake systemctl is): what macOS's does for the verbs a
 * takeover uses, answered from STATE and logged to STATE/calls.log.
 * - `bootstrap gui/<uid> <plist>` loads the plist (exit 5 when its label is loaded already) and runs its
 *   ProgramArguments for real, as launchd runs an agent: in a clean environment (HOME, launchd's default PATH, then the
 *   plist's EnvironmentVariables), in a session of its own, output to StandardOutPath; STATE/<label>.pid.
 * - `bootout gui/<uid>/<label>` stops the agent's processes, all of them (its group and every descendant), then
 *   unloads it (exit 3 when it isn't loaded).
 * - `print gui/<uid>` describes the login domain (always there here: a person is logged in).
 * - `print gui/<uid>/<label>` describes a loaded agent (`state = running`, `pid = N` while its process lives), and
 *   exits 113 ("Could not find service") for one that isn't loaded. There is no `list`: it answers for the
 *   caller's own domain, which over ssh isn't gui/<uid>, so a takeover must not rely on it.
 * Anything else exits 1, so a takeover that used another verb would fail here. KeepAlive isn't emulated.
 * The plist is read the way launchd reads one (Label, ProgramArguments, EnvironmentVariables, StandardOutPath), by
 * a reader of its own here: core's plist reader is the code under test.
 */
const FAKE_LAUNCHCTL = `
import { appendFileSync, existsSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const STATE = __STATE__;
const HOME = __HOME__;
const SETSID = __SETSID__;
const ENV = __ENV__;
const args = process.argv.slice(2);
appendFileSync(join(STATE, "calls.log"), args.join(" ") + "\\n");
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const pidOf = (label) => { const f = join(STATE, label + ".pid"); const pid = existsSync(f) ? Number(readFileSync(f, "utf8")) : 0; return pid && alive(pid) ? pid : 0; };
const loaded = (label) => existsSync(join(STATE, label + ".loaded"));
const dec = (s) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
const children = (pid) => { const r = Bun.spawnSync(["ps", "-o", "pid=", "--ppid", String(pid)]); return r.stdout.toString().split(/\\s+/).filter(Boolean).map(Number); };
const tree = (pid) => [pid, ...children(pid).flatMap(tree)];
const [verb, ...rest] = args;
if (verb === "print" && rest.length === 1 && /^gui\\/\\d+$/.test(rest[0])) {
  process.stdout.write(rest[0] + " = {\\n\\ttype = gui\\n}\\n");
  process.exit(0);
}
if (verb === "print" && rest.length === 1 && /^gui\\/\\d+\\/.+/.test(rest[0])) {
  const label = rest[0].split("/").slice(2).join("/");
  if (!loaded(label)) { console.error('Could not find service "' + label + '" in domain for user gui: ' + rest[0].split("/")[1]); process.exit(113); }
  const pid = pidOf(label);
  process.stdout.write(rest[0] + " = {\\n\\tactive count = " + (pid ? 1 : 0) + "\\n\\tpath = " + readFileSync(join(STATE, label + ".loaded"), "utf8") + "\\n\\tstate = " + (pid ? "running" : "not running") + "\\n" + (pid ? "\\tpid = " + pid + "\\n" : "") + "}\\n");
  process.exit(0);
}
if (verb === "bootstrap" && rest.length === 2 && /^gui\\/\\d+$/.test(rest[0])) {
  const text = readFileSync(rest[1], "utf8");
  const label = dec(/<key>Label<\\/key>\\s*<string>([^<]*)<\\/string>/.exec(text)?.[1] ?? "");
  if (!label) { console.error("Bootstrap failed: 22: Invalid argument"); process.exit(22); }
  if (loaded(label)) { console.error("Bootstrap failed: 5: Input/output error"); process.exit(5); }
  const argv = [.../<key>ProgramArguments<\\/key>\\s*<array>([\\s\\S]*?)<\\/array>/.exec(text)?.[1].matchAll(/<string>([^<]*)<\\/string>/g) ?? []].map((m) => dec(m[1]));
  const envBlock = /<key>EnvironmentVariables<\\/key>\\s*<dict>([\\s\\S]*?)<\\/dict>/.exec(text)?.[1] ?? "";
  const env = { ...ENV, HOME, PATH: "/usr/bin:/bin:/usr/sbin:/sbin" };
  for (const m of envBlock.matchAll(/<key>([^<]*)<\\/key>\\s*<string>([^<]*)<\\/string>/g)) env[dec(m[1])] = dec(m[2]);
  const out = dec(/<key>StandardOutPath<\\/key>\\s*<string>([^<]*)<\\/string>/.exec(text)?.[1] ?? join(STATE, label + ".log"));
  writeFileSync(join(STATE, label + ".loaded"), rest[1]);
  try {
    const fd = openSync(out, "a");
    const p = Bun.spawn([SETSID, ...argv], { env, cwd: HOME, stdin: "ignore", stdout: fd, stderr: fd });
    p.unref();
    writeFileSync(join(STATE, label + ".pid"), String(p.pid));
  } catch (e) { appendFileSync(join(STATE, label + ".log"), "spawn failed: " + e + "\\n"); }
  process.exit(0);
}
if (verb === "bootout" && rest.length === 1 && /^gui\\/\\d+\\/.+/.test(rest[0])) {
  const label = rest[0].split("/").slice(2).join("/");
  if (!loaded(label)) { console.error("Boot-out failed: 3: No such process"); process.exit(3); }
  const pid = pidOf(label);
  if (pid) {
    const all = tree(pid);
    try { process.kill(-pid, "SIGTERM"); } catch {}
    for (const q of all) { try { process.kill(q, "SIGTERM"); } catch {} }
    for (let i = 0; i < 150 && all.some(alive); i++) Bun.sleepSync(100);
    for (const q of all) { try { process.kill(q, "SIGKILL"); } catch {} }
  }
  rmSync(join(STATE, label + ".pid"), { force: true });
  rmSync(join(STATE, label + ".loaded"), { force: true });
  process.exit(0);
}
console.error("fake launchctl: '" + args.join(" ") + "' is not supported by the contracts' fake");
process.exit(1);
`;

export interface Launchd {
  /** ~/Library/LaunchAgents */
  agentsDir: string;
  /** Loaded, and the pid of its process (0: none). */
  agent(label: string): { loaded: boolean; pid: number };
  calls(): string[];
  /** Write a plist into ~/Library/LaunchAgents and (unless `load: false`) bootstrap it, as login would. */
  install(label: string, plist: string, opts?: { load?: boolean }): Promise<string>;
}

/** Give the machine launchd: the fake launchctl first on its PATH, and ~/Library/LaunchAgents. */
export function withLaunchd(m: Machine): Launchd {
  const state = join(m.user, ".fake", "launchd");
  const agentsDir = join(m.user, "Library", "LaunchAgents");
  mkdirSync(state, { recursive: true });
  mkdirSync(agentsDir, { recursive: true });
  writeFileSync(join(state, "calls.log"), "");
  const setsid = Bun.which("setsid");
  must(!!setsid, "setup: setsid (util-linux) is needed for the fake launchctl");
  // An agent gets launchd's environment, never the caller's: LANG and TMPDIR here, as a session has them.
  const base = { LANG: "C.UTF-8", TMPDIR: join(m.user, "tmp") };
  const script = FAKE_LAUNCHCTL.replace("__STATE__", JSON.stringify(state))
    .replace("__HOME__", JSON.stringify(m.user))
    .replace("__SETSID__", JSON.stringify(setsid))
    .replace("__ENV__", JSON.stringify(base));
  writeFileSync(join(m.user, ".fake", "bin", "launchctl"), `#!${process.execPath}\n${script}`, { mode: 0o755 });
  const agent = (label: string) => {
    const loaded = existsSync(join(state, `${label}.loaded`));
    const f = join(state, `${label}.pid`);
    let pid = existsSync(f) ? Number(readFileSync(f, "utf8")) : 0;
    try {
      if (pid) process.kill(pid, 0);
    } catch {
      pid = 0;
    }
    return { loaded, pid };
  };
  return {
    agentsDir,
    agent,
    calls: () => readFileSync(join(state, "calls.log"), "utf8").split("\n").filter(Boolean),
    async install(label, plist, opts = {}) {
      const file = join(agentsDir, `${label}.plist`);
      writeFileSync(file, plist, { mode: 0o644 });
      if (opts.load !== false) {
        const r = await m.run(["launchctl", "bootstrap", "gui/501", file]);
        must(r.code === 0, `setup: launchctl bootstrap ${label} exited ${r.code}: ${r.stderr}`);
      }
      return file;
    },
  };
}

/** A plist as Parachute's own code writes one (renderManagedLaunchdPlist): label, program, environment, keep-alive, log. */
export function agentPlist(label: string, argv: string[], env: Record<string, string>, log: string): string {
  const x = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const envXml = Object.entries(env)
    .map(([k, v]) => `    <key>${x(k)}</key>\n    <string>${x(v)}</string>`)
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<!-- Generated by parachute — do not edit by hand. (made up for the contracts) -->
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${x(label)}</string>
  <key>ProgramArguments</key>
  <array>
${argv.map((a) => `    <string>${x(a)}</string>`).join("\n")}
  </array>
${envXml ? `  <key>EnvironmentVariables</key>\n  <dict>\n${envXml}\n  </dict>\n` : ""}  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>StandardOutPath</key>
  <string>${x(log)}</string>
  <key>StandardErrorPath</key>
  <string>${x(log)}</string>
</dict>
</plist>
`;
}
