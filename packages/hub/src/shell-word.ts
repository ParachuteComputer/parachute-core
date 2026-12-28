/**
 * Names and paths put into the commands Parachute suggests. The one place that quotes them, for the hub and core
 * (packages/cli): a folder's name can hold anything, and a suggested command is pasted into a shell.
 */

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
