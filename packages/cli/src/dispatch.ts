// The one command of Parachute v0.8 (PLAN §2.5), under three names:
//
//   parachute-core <command>   the hub's commands (serve, auth, …), `vault <command>` for the vault's, and `version`
//   parachute <command>        the hub's commands, as @openparachute/hub 0.7 had them
//   parachute-vault <command>  the vault's commands, as @openparachute/vault 0.7 had them
//
// `parachute` and `parachute-vault` are aliases inside the unpacked folder only, for Prism's PARACHUTE_BIN /
// PARACHUTE_VAULT_BIN and Benjamin's suite. Our installer never links them onto a shared PATH.
//
// Every name answers `version` / `--version` with core's version, and `version --json` with
// {name: "@openparachute/core", version, schema, bun}: it is one program with one version.
//
// `serve` (under `parachute-core` and `parachute`) runs the vault inside this process (lane A2, ./serve.ts). Until the
// Nov 3 decision the child path stays (`PARACHUTE_PROCESS_MODEL=child`): `serve` is the hub's, and the hub starts its
// vault as `parachute-vault serve`. bin/ puts itself first on PATH (bin/parachute-core), so that child is this
// install's own vault, never an older `parachute-vault` found on PATH (PLAN §2.1).
//
// Before any command runs, under every name (lane B, PLAN §3, fixes 3 and 4):
//   - the umask is 077, so every folder this program (or a child it starts) creates is 0700 and every file 0600,
//     the databases' -wal and -shm included;
//   - a home with a database newer than this program is refused with exit 6, before anything opens it, so the home
//     is byte-identical afterwards. Only `version` still answers (help is a command: the moved CLIs touch the home
//     before they read their arguments);
//   - `serve --embedded` puts back loosened modes, and `serve --embedded` or `serve --offline` runs offline:
//     PARACHUTE_OFFLINE=1 for this process and every child (no registry lookup, Buzz poller, model download,
//     outbound webhook or mirror push).
//
// `parachute-core probe` checks that one vault on a running box opens and answers, through the hub (probe.ts, audit
// L6-03). It is a client: it touches no home, so it runs before the checks above. So is `parachute-core jobs run`
// (jobs.ts): it takes one kind of `job` record from a vault as it appears, and runs the box owner's command on it.
//
// `parachute-core install` installs this bundle (install.ts, lane D). It is no longer the hub's module installer,
// which runs `bun add -g` into the old global install; `parachute install` (the hub's name) still is.
//
// Lane C: `serve --embedded` is core's own (embedded.ts), after those checks on the home it names (--home, else
// PARACHUTE_HOME). Lane E: so is `bootstrap --embedded` (bootstrap.ts), the host's one-step setup, behind the same
// checks on the home it names. `parachute-core takeover` (takeover.ts) moves a home the old programs keep onto v0.8,
// and a box `serve` on such a home refuses with exit 7 until it has. While it holds a home, the commands that install, upgrade, expose, migrate or drive modules
// are refused with managed_by_host, exit 2 (managed.ts, PLAN §3).
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { READABLE_SCHEMA_VERSION, SCHEMA_VERSION } from "@openparachute/vault/core/src/schema.ts";
import core from "../../../package.json" with { type: "json" };
import { homeDir, newerData, repairModes } from "./home.ts";
import type { Notice } from "./front.ts";
import { managedRefusal } from "./managed.ts";

export type Role = "core" | "hub" | "vault";

const HUB_CLI = fileURLToPath(import.meta.resolve("@openparachute/hub/src/cli.ts"));
const VAULT_CLI = fileURLToPath(import.meta.resolve("@openparachute/vault/src/cli.ts"));
/** This program's package root (packages/cli/src → ../../..). */
const CORE_ROOT = fileURLToPath(new URL("../../../", import.meta.url)).replace(/\/$/, "");

export function versionJson(): { name: string; version: string; schema: number; bun: string } {
  // schema: the vault's data schema (vault core/src/schema.ts), what a newer-data check compares (PLAN §3, E7).
  return { name: core.name, version: core.version, schema: SCHEMA_VERSION, bun: Bun.version };
}

function coreHelp(): string {
  return [
    `parachute-core ${core.version}: Parachute's vault and hub as one program.`,
    "",
    "  parachute-core version [--json]   this program's name, version, data schema and Bun",
    "  parachute-core vault <command>    the vault's commands (what `parachute-vault <command>` was)",
    "  parachute-core install [--prefix <dir>]   install this bundle for you (default ~/.local/share/parachute-core)",
    "  parachute-core bootstrap --embedded …     set up a host-managed home in one step (see `bootstrap --help`)",
    "  parachute-core takeover [--dry-run]       move a home the old hub and vault (0.7) keep onto v0.8",
    "  parachute-core probe --url <hub> --vault <name>   check one vault opens and answers (REST and MCP)",
    "  parachute-core jobs run --kind <kind> … -- <command>   take one kind of job record as it appears, run your command on it (also `parachute jobs`)",
    "  parachute-core <command>          the hub's commands (what `parachute <command>` was): serve, auth, …",
    "",
    "The hub's commands, for reference:",
    "",
  ].join("\n");
}

/** What a name and its arguments run: a built-in answer, or one of the moved CLIs with the arguments it gets. */
export function route(
  role: Role,
  argv: string[],
): { print: string } | { frontHelp: true } | { user: string[] } | { changes: string[] } | { config: string[] } | { backup: string[]; old?: true } | { restore: string[] } | { install: string[] } | { probe: string[] } | { jobs: string[] } | { embedded: string[] } | { bootstrap: string[] } | { takeover: string[] } | { cli: "hub" | "vault"; argv: string[] } {
  if (role === "core" && argv[0] === "install") return { install: argv.slice(1) };
  if (role === "core" && argv[0] === "probe") return { probe: argv.slice(1) };
  // `parachute jobs run` too: the name a box owner types (the hub's CLI has no `jobs`)
  if (role !== "vault" && argv[0] === "jobs") return { jobs: argv.slice(1) };
  if (role === "core" && argv[0] === "takeover") return { takeover: argv.slice(1) };
  const cli = role === "vault" || (role === "core" && argv[0] === "vault") ? "vault" : "hub";
  const args = role === "core" && argv[0] === "vault" ? argv.slice(1) : argv;
  const [cmd, ...rest] = args;
  if (cmd === "version" || cmd === "--version" || cmd === "-v") {
    return { print: rest.includes("--json") ? JSON.stringify(versionJson()) : core.version };
  }
  // `parachute help` (no --all): the front door's help (front.ts), after the home's checks.
  if (role === "hub" && (args.length === 0 || (["help", "--help", "-h"].includes(cmd!) && !rest.includes("--all")))) return { frontHelp: true };
  // `parachute user` (any subcommand not already rewritten to `auth ...` by frontDoor, e.g. `user --help`, `user`, `user bogus`).
  if (role !== "vault" && cli === "hub" && cmd === "user") return { user: rest };
  // `changes` (front.ts) reads only the map it ships and the home's usage log, so it answers before any check.
  if (cli === "hub" && cmd === "changes") return { changes: rest };
  // `config` (settings.ts) is the home's parachute.yaml; `parachute-vault config` stays the vault's own.
  if (role !== "vault" && cli === "hub" && cmd === "config") return { config: rest };
  // `backup` is core's (backup.ts): the whole home. The vault's old `backup [status] [--schedule]` comes here too.
  if (cli === "hub" && cmd === "backup") return { backup: rest };
  if (cli === "vault" && cmd === "backup") return { backup: rest, old: true };
  if (cli === "hub" && cmd === "restore") return { restore: rest };
  if (cli === "hub" && cmd === "serve" && rest.includes("--embedded")) return { embedded: rest };
  if (cli === "hub" && cmd === "bootstrap") return { bootstrap: rest };
  return { cli, argv: args };
}

/** Exit codes (PLAN §3): 6, data newer than this binary; 5, a home that can't be used (here: can't be checked). */
export const EXIT_NEWER_DATA = 6;
export const EXIT_HOME_UNUSABLE = 5;
/** Exit 7 (PLAN §8.0): the old programs still own the home; run `parachute-core takeover`. */
export const EXIT_OLD_PROGRAMS = 7;


/**
 * The vault child of `serve --embedded` (child path) stops when that serve is gone, even after a SIGKILL that
 * gave it no chance to stop its vault: a SIGTERM to itself runs the vault's own shutdown. Without this, the
 * orphan keeps the vault port and its databases open (PLAN §2.2, §3 "parent death").
 */
function stopWithEmbeddedParent(): void {
  const raw = process.env.PARACHUTE_EMBEDDED_PARENT;
  if (raw === undefined) return;
  const parent = Number(raw);
  // Started for an embedded serve that is already gone: there is nothing to serve for.
  if (!Number.isInteger(parent) || parent <= 1 || process.ppid !== parent) {
    console.error(`parachute-vault serve: the serve --embedded that started it (pid ${raw}) is gone; not starting`);
    process.exit(75);
  }
  const timer = setInterval(() => {
    if (process.ppid === parent) return;
    clearInterval(timer); // once: the vault's own shutdown takes it from here
    process.kill(process.pid, "SIGTERM");
  }, 500);
  timer.unref();
}

/**
 * `--home <dir>` or `--home=<dir>` among `serve --embedded`'s arguments, if given, and whether it is given more
 * than once (serve refuses that with exit 2, and nothing may check or repair a home before it does).
 */
function homeFlag(args: string[]): { home?: string; twice: boolean } {
  const found: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--home") found.push(args[i + 1] ?? "");
    else if (args[i]!.startsWith("--home=")) found.push(args[i]!.slice("--home=".length));
  }
  return { home: found[0], twice: found.length > 1 };
}

/**
 * Run as `role` with this process's arguments. The moved CLIs run in this process, as if started directly.
 * `notice`: an old name was used (front.ts); it is said, and counted, once the home has passed its checks.
 */
export async function dispatch(role: Role, notice?: Notice): Promise<void> {
  process.umask(0o077);
  // The hub's code reads this (packages/hub/src/core-host.ts) to know it runs inside core: init writes a unit that
  // runs core, and every install, upgrade and update check uses the vault core carries instead of npm's 0.7 one.
  // Set first, so the unit's own serve (whose in-process path never returns) and its admin API have it too.
  process.env.PARACHUTE_CORE_ROOT = CORE_ROOT;
  const argv = process.argv.slice(2);
  const r = route(role, argv);
  if ("print" in r) {
    console.log(r.print);
    return;
  }
  if ("changes" in r) {
    const { changes } = await import("./front.ts");
    process.exit(changes(r.changes, homeDir()));
  }
  if ("user" in r) {
    const { userHelp } = await import("./front.ts");
    const [sub, sub2] = r.user;
    if (
      sub === undefined ||
      sub === "--help" ||
      sub === "-h" ||
      sub === "help" ||
      (sub === "pubkey" && (sub2 === undefined || sub2 === "--help" || sub2 === "-h" || sub2 === "help"))
    ) {
      console.log(userHelp());
      process.exit(0);
    }
    console.error(`parachute user: unknown command '${r.user.join(" ")}'\n${userHelp()}`);
    process.exit(2);
  }
  if ("install" in r) {
    const { install } = await import("./install.ts");
    process.exit(install(r.install));
  }
  // `probe` is a client of a running box (probe.ts): it opens no home, so it runs before the home checks.
  if ("probe" in r) {
    const { probe } = await import("./probe.ts");
    process.exit(await probe(r.probe));
  }
  // `jobs run` is a client too (jobs.ts): it takes job records from a running box, and opens no home.
  if ("jobs" in r) {
    const { jobs } = await import("./jobs.ts");
    process.exit(await jobs(r.jobs));
  }
  // `serve --embedded` and `bootstrap` name their home with --home or PARACHUTE_HOME; with neither they exit 2
  // before touching anything (embedded.ts, bootstrap.ts), so there is no home to check.
  const embeddedArgs = "embedded" in r ? r.embedded : undefined;
  const bootstrapArgs = "bootstrap" in r ? r.bootstrap : undefined;
  const hostArgs = embeddedArgs ?? bootstrapArgs;
  const takeoverArgs = "takeover" in r ? r.takeover : undefined;
  if (hostArgs || takeoverArgs) {
    const flag = homeFlag(hostArgs ?? takeoverArgs!);
    if (flag.twice) {
      console.error(`parachute ${embeddedArgs ? "serve --embedded" : bootstrapArgs ? "bootstrap" : "takeover"}: --home given twice`);
      process.exit(2);
    }
    if (flag.home) process.env.PARACHUTE_HOME = resolve(flag.home);
  }
  const home = homeDir();
  // `upgrade` says what it was asked before anything looks at the home (upgrade.ts): an unknown flag or service
  // exits 2 with the home untouched. Every other path below starts with the step itself (the backup, the record).
  let upgradeAsk: import("./upgrade.ts").UpgradeAsk | undefined;
  if ("cli" in r && r.cli === "hub" && r.argv[0] === "upgrade") {
    const { parseUpgrade, upgradeHelp, upgradeUsage } = await import("./upgrade.ts");
    upgradeAsk = parseUpgrade(r.argv.slice(1));
    if (upgradeAsk.kind === "hub") {
      // Will the hub's upgrade find what it was asked for? Its own lookup says, reading services.json without
      // writing to it: an unknown service, or a services.json it can't read, is refused here, not after the step.
      const { upgradeTargetProblem } = await import("@openparachute/hub/src/commands/upgrade.ts");
      const problem = await upgradeTargetProblem(upgradeAsk.service, join(home, "services.json"));
      if (problem) upgradeAsk = { kind: "usage", message: problem };
    }
    if (upgradeAsk.kind === "usage") {
      console.error(`parachute upgrade: ${upgradeAsk.message}\n${upgradeUsage()}`);
      process.exit(2);
    }
    if (upgradeAsk.kind === "help") {
      console.log(upgradeHelp());
      return;
    }
    // The hub's own upgrade gets the arguments as understood, not as typed: its parser can't then refuse them.
    if (upgradeAsk.kind === "hub") r.argv = ["upgrade", ...upgradeAsk.argv];
  }
  // The vault has no `upgrade` of its own (it is part of this program), and its CLI would say so only after the
  // step: `vault upgrade --check` must not back the home up and record it either.
  if ("cli" in r && ((r.cli === "vault" && r.argv[0] === "upgrade") || (r.cli === "hub" && r.argv[0] === "vault" && r.argv[1] === "upgrade"))) {
    const { upgradeUsage } = await import("./upgrade.ts");
    console.error(`parachute vault upgrade: the vault is part of this program; upgrade it with \`parachute upgrade\`\n${upgradeUsage()}`);
    process.exit(2);
  }
  // `backup` only reads the home (VACUUM INTO, file copies), so it runs before the newer-data and rolled-back checks:
  // a backup of a home this program can't serve is still a backup, and the scheduled one must never stop at them
  // (a large database with a live WAL can't be checked on macOS, home.ts readDatabase). It writes only its own folder
  // (and parachute.yaml, for `schedule`).
  if ("backup" in r) {
    const { backupCommand, oldBackupArgs } = await import("./backup.ts");
    if (notice) {
      const { announce } = await import("./front.ts");
      announce(notice, home);
    }
    process.exit(backupCommand(r.old ? oldBackupArgs(r.backup) : r.backup, home));
  }
  // `restore` (restore.ts) puts a snapshot back: it takes the release lock itself (exclusive) and refuses while anything
  // holds the home, so it runs before the checks that would hold that lock shared, or take a release step, on the home
  // it is about to move aside. A missing home (the disk it was on died) is restored too.
  if ("restore" in r) {
    const { restoreCommand } = await import("./restore.ts");
    process.exit(restoreCommand(r.restore, home));
  }
  // Every command but `version` (answered above) runs behind the check, help included: the moved CLIs do work on
  // the home before they read their arguments (the vault moves older layouts first), so `serve --help` is a command.
  const { HUB_SCHEMA_VERSION } = await import("@openparachute/hub/src/hub-db.ts");
  const name = role === "core" ? "parachute-core" : role === "hub" ? "parachute" : "parachute-vault";
  /** The newer-data check: the exit code to stop with (having said why), or null. Run again under the release lock. */
  const newerCheck = (): number | null => {
    const { newer, unchecked } = newerData(home, { hub: HUB_SCHEMA_VERSION, vault: READABLE_SCHEMA_VERSION });
    if (newer.length > 0) {
      console.error(`${name}: this home was written by a newer Parachute (${core.name} ${core.version} here):`);
      for (const line of newer) console.error(`  ${line}`);
      console.error("Nothing was opened or changed. Run the newer version, or restore a backup made for this one.");
      return EXIT_NEWER_DATA;
    }
    if (unchecked.length > 0) {
      console.error(`${name}: can't check this home's data without changing it:`);
      for (const line of unchecked) console.error(`  ${line}`);
      console.error("Nothing was opened or changed. Stop what holds it open, or make room in the temp folder, and retry.");
      return EXIT_HOME_UNUSABLE;
    }
    return null;
  };
  if (!hostArgs || process.env.PARACHUTE_HOME) {
    const stop = newerCheck();
    if (stop !== null) process.exit(stop);
  }
  // The 0.7 cutover is not for core: it writes a unit that runs the hub's own serve (no release step, no backup, no
  // refusal of a rolled-back home), stops whatever holds the hub's port (core, when it is serving) and starts that
  // unit. Inside core the hub makes no such offer (migrate-offer.ts); asked for by name, it is refused here, first.
  if ("cli" in r && r.cli === "hub" && r.argv[0] === "migrate" && r.argv.includes("--to-supervised")) {
    console.error("parachute migrate --to-supervised: not in this program. It was the 0.7 hub's move to a supervised unit, and its unit runs the hub alone. This home is served by `parachute serve`: under core's own unit after a takeover (`systemctl --user status parachute-core`), or the unit `parachute init` writes. Nothing was changed.");
    process.exit(2);
  }
  // A home marked rolled back to another release (or cut off mid-restore) is opened by no command of this one, the
  // host's `serve --embedded` and `bootstrap`, `config` and an old name's usage count included (release.ts
  // homeRefusal). Only `upgrade` (it is the way forward, and the way to finish a restore), `takeover` and help go on.
  if (!upgradeAsk && !takeoverArgs && !("frontHelp" in r) && (!hostArgs || process.env.PARACHUTE_HOME)) {
    const { homeRefusal } = await import("./release.ts");
    const refused = homeRefusal(home);
    if (refused) {
      console.error(`${name}: ${refused.message}`);
      process.exit(refused.code);
    }
  }
  // An old name is said, and counted in the home's usage log, only once the command is going to run: for a command
  // of the moved CLIs that is after the release step below, so one refused there leaves nothing in the home.
  const sayNotice = async () => {
    if (!notice) return;
    const { announce } = await import("./front.ts");
    announce(notice, home);
    notice = undefined;
  };
  if (!("cli" in r)) await sayNotice();
  if ("frontHelp" in r) {
    const { frontHelp } = await import("./front.ts");
    console.log(frontHelp());
    return;
  }
  if ("config" in r) {
    const { configCommand } = await import("./settings.ts");
    process.exit(configCommand(r.config, home));
  }
  if (embeddedArgs) {
    process.env.PARACHUTE_OFFLINE = "1";
    if (process.env.PARACHUTE_HOME) for (const line of repairModes(home)) console.error(`parachute: mode repaired: ${line}`);
    const { serveEmbedded } = await import("./embedded.ts");
    process.exit(await serveEmbedded(embeddedArgs));
  }
  if (bootstrapArgs) {
    // bootstrap --embedded opens the home like serve --embedded does, so it puts back loosened modes too (PLAN §3).
    if (process.env.PARACHUTE_HOME && bootstrapArgs.includes("--embedded")) {
      for (const line of repairModes(home)) console.error(`parachute: mode repaired: ${line}`);
    }
    const { bootstrap } = await import("./bootstrap.ts");
    process.exit(await bootstrap(bootstrapArgs));
  }
  if (takeoverArgs) {
    const { takeover } = await import("./takeover.ts");
    process.exit(await takeover(takeoverArgs));
  }
  if (!("cli" in r)) return;
  if (upgradeAsk?.kind === "rollback") {
    const { rollback } = await import("./release.ts");
    process.exit(await rollback(home, r.argv.slice(1)));
  }
  // `upgrade --check` works on a copy (upgrade.ts): it must never reach the step below on the home it was asked
  // about. Only its own run on that copy goes on (isCheckCopy), takes the step there and then opens the copy.
  let checkCopy = false;
  if (upgradeAsk?.kind === "check") {
    const { check, isCheckCopy } = await import("./upgrade.ts");
    checkCopy = isCheckCopy(home);
    if (!checkCopy && process.env.PARACHUTE_UPGRADE_CHECK_COPY !== undefined) {
      // Started as a check's run on its copy, but this home isn't that copy: never a check of a check.
      console.error("parachute upgrade --check: this is not the copy this run was started for; nothing was opened");
      process.exit(2);
    }
    if (!checkCopy) {
      const refusal = managedRefusal("hub", ["upgrade"]);
      if (refusal) {
        console.error(refusal);
        process.exit(2);
      }
      process.exit(await check(home, upgradeAsk));
    }
  }
  if (upgradeAsk?.kind === "core") {
    // This program's own upgrade (upgrade.ts): the step asked for by name on a home another release served last
    // (the only way a rolled-back home moves forward), else the newer release from the home's channel.
    const refusal = managedRefusal("hub", ["upgrade"]);
    if (refusal) {
      console.error(refusal);
      process.exit(2);
    }
    const { upgradeCore } = await import("./upgrade.ts");
    process.exit(await upgradeCore(home, upgradeAsk, newerCheck));
  }
  // `stop`, `start` and `restart` of the whole service, where core's own unit serves this home (unit.ts): the
  // unit's, through systemctl. No database is opened and no step taken here; the unit's serve takes it at its start.
  if (r.cli === "hub" && ["stop", "start", "restart"].includes(r.argv[0] ?? "") && !["--help", "-h"].includes(r.argv[1] ?? "")) {
    const { coreUnitServes, coreUnitVerb, wholeService } = await import("./unit.ts");
    if (wholeService(r.argv.slice(1)) && coreUnitServes(home) && !managedRefusal("hub", r.argv)) process.exit(coreUnitVerb(r.argv[0]!));
  }
  if (r.cli === "hub" && r.argv[0] === "serve" && !["--help", "-h"].includes(r.argv[1] ?? "") && process.env.PARACHUTE_EMBEDDED_PARENT === undefined && process.env.PARACHUTE_TAKEOVER_CHECK !== "1") {
    // Before core's serve opens anything (the step below included): on a taken-over home, an old unit the takeover
    // paused that could start again is fenced off and stopped (#127). A home taken over by an earlier release is
    // fixed this way at the first start of this one, however it was installed. Files only, unless one is found.
    const { fenceLeftovers } = await import("./takeover.ts");
    fenceLeftovers(home, (s) => console.error(`parachute serve: ${s}`));
  }
  {
    // The first time this release opens a home an older one served: record the step and back the databases up
    // first (release.ts). Not a host's (embedded) home, nor one the old 0.7 programs still own. A home marked
    // rolled back is refused here (exit 7); only `upgrade` above, and its check on a copy, take the step on one.
    const { beforeOpenOrExit } = await import("./release.ts");
    // `stop` and `restart` of the whole service, and `logs`, take no step while another release's server still runs
    // on the home: they only talk to the service manager or read log files. Not `status`, nor `stop <module>`:
    // those open hub.db, and this release opening it adds its tables to a database the other is serving.
    const lifecycle = r.cli === "hub" && (r.argv[0] === "logs" ||
      (["stop", "restart"].includes(r.argv[0] ?? "") && (r.argv[1] === undefined || r.argv[1] === "hub")));
    const code = beforeOpenOrExit(home, newerCheck, checkCopy, lifecycle);
    if (code !== null) process.exit(code);
  }
  if (checkCopy) {
    const { openCopy } = await import("./upgrade.ts");
    process.exit(await openCopy(home));
  }
  await sayNotice();
  if (r.cli === "hub" && r.argv[0] === "keys") {
    // `keys` (and its alias `tokens`) is core's (keys.ts): answered here, or mapped onto the hub's auth commands.
    const { keysCommand } = await import("./keys.ts");
    const k = keysCommand(r.argv.slice(1));
    if ("exit" in k) process.exit(k.exit);
    r.argv = k.argv;
  }
  const refusal = managedRefusal(r.cli, r.argv);
  if (refusal) {
    console.error(refusal);
    process.exit(2);
  }
  if (r.cli === "vault" && r.argv[0] === "serve") stopWithEmbeddedParent();
  // Lane E (PLAN §8.0): a box serve (the hub's, or the vault's on its own) on a home the old 0.7 programs still own
  // refuses with exit 7 and points at `parachute-core takeover`, before it opens anything. The vault child of a
  // `serve --embedded` is the host's (embedded homes are adopted in place, PLAN §3).
  const serving = r.argv[0] === "serve" && !["--help", "-h"].includes(r.argv[1] ?? "");
  if (serving && (r.cli === "hub" || process.env.PARACHUTE_EMBEDDED_PARENT === undefined)) {
    const { serveRefusal } = await import("./takeover.ts");
    const refused = serveRefusal(home);
    if (refused) {
      console.error(refused);
      process.exit(EXIT_OLD_PROGRAMS);
    }
  }
  // parachute.yaml (settings.ts): its settings go into effect before the hub or the vault reads any (env still wins).
  // A broken file stops `serve`, which must not start on settings it could not read; other commands say so and go on.
  // Not in the vault a host-managed `serve --embedded` starts (PARACHUTE_EMBEDDED_PARENT): the host's flags and env rule.
  if (process.env.PARACHUTE_EMBEDDED_PARENT === undefined) {
    const { applyParachuteYaml, SettingsError } = await import("./settings.ts");
    try {
      applyParachuteYaml(home, { server: r.cli === "hub" });
    } catch (err) {
      if (!(err instanceof SettingsError)) throw err;
      console.error(`${name}: ${err.message}`);
      if (serving) process.exit(2);
      console.error(`${name}: going on without ${"parachute.yaml"}`);
    }
    // A box still carrying a `parachute-scribe` row moves to the http engine once (vault/.env), before any serve
    // (in-process, child, or a standalone vault) starts the vault. After the yaml, so an engine chosen there wins.
    if (serving) {
      const { migrateScribeRowToHttpEngine } = await import("./scribe-migration.ts");
      try {
        migrateScribeRowToHttpEngine(home, { env: process.env, log: (line) => console.log(`${name}: ${line}`) });
      } catch (err) {
        // Best effort: the legacy SCRIBE_URL / services.json fallbacks still work, so never block a start on it.
        console.error(`${name}: scribe migration skipped (${err instanceof Error ? err.message : String(err)})`);
      }
    }
  }
  if (r.cli === "hub" && r.argv[0] === "serve") {
    if (r.argv.includes("--offline")) process.env.PARACHUTE_OFFLINE = "1";
    // The hub's `serve` takes no --offline of its own: it reads PARACHUTE_OFFLINE.
    r.argv = r.argv.filter((a) => a !== "--offline");
  }
  if (role === "core" && r.cli === "hub" && (argv.length === 0 || ["help", "--help", "-h"].includes(argv[0]!))) {
    console.log(coreHelp());
  }
  // A vault served here says in its 503s how a lost database comes back: only a restore this home takes (backup.ts).
  if (serving) {
    const { setRestoreWaysProbe } = await import("@openparachute/vault/src/backup-health.ts");
    const { restoreWays } = await import("./backup.ts");
    setRestoreWaysProbe((vault) => restoreWays(home, [vault], { forAnyone: true }).vaults.get(vault)!);
  }
  if (r.cli === "hub" && r.argv[0] === "serve") {
    const { processModel, serveInProcess } = await import("./serve.ts");
    if (processModel() === "in-process") await serveInProcess(r.argv.slice(1));
    // The child model (the hub's own serve, in this process) arms the same one timer; its vault child's /health
    // doesn't carry the backup status (status and doctor do). When this process exits, a backup under way stops too.
    if (!["--help", "-h", "help"].includes(r.argv[1] ?? "")) {
      const { armBackupSchedule } = await import("./backup.ts");
      const backups = armBackupSchedule(home);
      process.on("exit", () => void backups.stop());
    }
  }
  // `status` and `doctor` report the home's backup, and which restores work here (backup.ts): the hub's code asks
  // through these probes.
  if (r.cli === "hub") {
    const [{ setBackupHealthProbe, setRestoreWaysProbe }, { backupHealth, restoreWays }] = await Promise.all([import("@openparachute/hub/src/backup-health.ts"), import("./backup.ts")]);
    setBackupHealthProbe(() => backupHealth(home));
    setRestoreWaysProbe((lost, hubLost) => restoreWays(home, lost, { hubLost }));
  }
  const entry = r.cli === "hub" ? HUB_CLI : VAULT_CLI;
  // Both CLIs read process.argv.slice(2) when they load, and may start themselves again from process.argv[1].
  process.argv = [process.argv[0]!, entry, ...r.argv];
  await import(entry);
}
