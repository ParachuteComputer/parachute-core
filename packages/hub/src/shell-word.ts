/**
 * Names and paths put into the commands Parachute suggests. The one place that quotes them, for the hub and core
 * (packages/cli): a folder's name can hold anything, and a suggested command is pasted into a shell.
 */
import { statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

/** One word of a shell command: as it is when plain, else in single quotes. */
export const shellWord = (s: string): string => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replaceAll("'", `'\\''`)}'`);

/**
 * Whether a vault's name can be given in a command (`--vault <name>`): the names a vault may have (vault-name.ts; one
 * reserved since still counts), but not one that starts like an option. Another folder's name is only ever shown.
 */
export const commandName = (name: string): boolean => /^[a-z0-9_][a-z0-9_-]{1,31}$/.test(name);

/** Quoted, on one line, control characters and backticks escaped (hints put commands in those). */
const quoted = (s: string): string => JSON.stringify(s).replace(/[`\p{C}\p{Zl}\p{Zp}]/gu, (c) => `\\u{${c.codePointAt(0)!.toString(16)}}`);

/** A name, or a path holding it, as text: as it is when `commandName`, else quoted. */
export const asText = (name: string, s = name): string => (commandName(name) ? s : quoted(s));

/** A path as text: as it is when one plain word, else quoted. */
export const pathText = (path: string): string => (shellWord(path) === path ? path : quoted(path));

/**
 * Whether what is beside the home is on another disk, or the root: in a container (its home a volume, `/data`) that is
 * gone when the container is made again. The vault's 503 has its own copy (vault-store.ts).
 */
function topOfDisk(home: string): boolean {
  const parent = dirname(resolve(home));
  try {
    return parent === dirname(parent) || statSync(home).dev !== statSync(parent).dev;
  } catch {
    return true;
  }
}

/** The command that copies a vault's folder, its attachments with it, beside the home, or in it at the top of a disk. */
export const copyAside = (home: string, vault: string): string =>
  `cp -a ${shellWord(join(home, "vault", "data", vault))} ${shellWord(join(topOfDisk(home) ? home : dirname(resolve(home)), `${vault}-kept-${new Date().toISOString().slice(0, 19).replace(/[-:]/g, "")}`))}`;

/** The first step for a lost or damaged vault, before any backup or restore. A backup copies attachments by the vault's database. */
export const keepFirst = (home: string, vault: string): string =>
  `First copy its folder aside, since a backup doesn't copy the attachments of a vault whose database is lost or damaged: ${commandName(vault) ? `\`${copyAside(home, vault)}\`` : asText(vault, `vault/data/${vault}`)} (attachments kept elsewhere, by ASSETS_DIR or a link, stay where they are)`;
