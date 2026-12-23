// Backups encrypted to an age public key (`backup.encrypt_to`; docs/BACKUPS.md "Encrypted backups").
//
// The box holds the public key only, so it can write a backup and never read one back. Encrypting and decrypting are
// the `age` program's (https://age-encryption.org), run as a child, so anyone can open a backup with age and tar alone.
// What an encrypted backup holds is backup.ts's; opening one is restore.ts `decryptSnapshot`.
import { randomBytes } from "node:crypto";
import { chmodSync, readFileSync } from "node:fs";

/** What an encrypted snapshot folder holds beside its manifest.json: a tar of the full manifest.json and home/. */
export const SEALED_ARCHIVE = "snapshot.tar.age";
/** The manifest version of an encrypted snapshot. A release from before it finds no home/ there and refuses to restore it. */
export const SEALED_VERSION = 3;

const BECH32 = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";

/** A bech32 string's checksum holds (BIP 173), so a mistyped key is refused when it is set, not at the next backup. */
function bech32Ok(s: string): boolean {
  const at = s.lastIndexOf("1");
  const hrp = s.slice(0, at);
  const data = [...s.slice(at + 1)].map((c) => BECH32.indexOf(c));
  if (data.includes(-1)) return false;
  const values = [...[...hrp].map((c) => c.charCodeAt(0) >> 5), 0, ...[...hrp].map((c) => c.charCodeAt(0) & 31), ...data];
  let chk = 1;
  for (const v of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3].forEach((g, i) => {
      if ((top >>> i) & 1) chk ^= g;
    });
  }
  return chk >>> 0 === 1;
}

/** Why `v` is no age public key, in words; null when it is one. Never repeats `v`: it may be the private key. */
export function recipientProblem(v: string): string | null {
  if (/AGE-SECRET-KEY-/i.test(v)) return "is an age private key. Remove it from here, keep it off this machine, and set its public key (it starts with age1; `age-keygen -y <key file>` prints it)";
  // The two kinds age-keygen makes: X25519 (62 characters) and, from age 1.3, post-quantum (age1pq1, about 2000).
  if (/^age1([02-9ac-hj-np-z]{58}|pq1[02-9ac-hj-np-z]{1900,2000})$/.test(v) && bech32Ok(v)) return null;
  return "must be one age public key (age1…), whole, as `age-keygen` prints it; this one is mistyped, cut short or another kind";
}

/** A public key short enough for a line: a post-quantum one is about 2000 characters. */
export const shortKey = (v: string): string => (v.length > 70 ? `${v.slice(0, 14)}…${v.slice(-6)}` : v);

/** Folders a service's PATH often lacks (launchd gives /usr/bin:/bin:/usr/sbin:/sbin) and age is installed in. */
const USUAL = "/opt/homebrew/bin:/usr/local/bin:/home/linuxbrew/.linuxbrew/bin:/usr/bin";

/** The `age` program: on the PATH, else where it is usually installed. */
export function findAge(env: NodeJS.ProcessEnv): string | null {
  return Bun.which("age", { PATH: env.PATH ?? process.env.PATH ?? "" }) ?? Bun.which("age", { PATH: USUAL });
}

/** Run a program to its end and return what it printed; throws what it said when it fails. */
export function runTool(cmd: string[], what: string, env: NodeJS.ProcessEnv = process.env, stdin: "ignore" | Uint8Array = "ignore"): Uint8Array {
  let r: Bun.SyncSubprocess<"pipe", "pipe">;
  try {
    r = Bun.spawnSync(cmd, { env, stdin, stdout: "pipe", stderr: "pipe" });
  } catch (err) {
    throw new Error(`${what}: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (r.exitCode !== 0) throw new Error(`${what}: ${(r.stderr?.toString() ?? "").trim().split("\n")[0]?.slice(0, 300) || `exit ${r.exitCode ?? r.signalCode}`}`);
  return r.stdout;
}

/** The key file's contents, to hand to each `age` run. One kept behind a passphrase is opened here, so age asks once. */
export function readIdentity(age: string, file: string, env: NodeJS.ProcessEnv): Uint8Array {
  const raw = readFileSync(file);
  if (!/^(age-encryption\.org\/|-----BEGIN AGE ENCRYPTED FILE-----)/.test(raw.subarray(0, 64).toString("latin1"))) return raw;
  return runTool([age, "-d", "--", file], "age could not open the key file", env);
}

/** Encrypt the file `src` to `to`, into `dest` (0600). */
export function encryptFile(age: string, to: string, src: string, dest: string): void {
  runTool([age, "-r", to, "-o", dest, "--", src], "age could not encrypt");
  chmodSync(dest, 0o600);
}

/** A name for an encrypted attachment that says nothing about it. */
export const SEALED_NAME = /^[0-9a-f]{32}\.age$/;
export const sealedName = (): string => `${randomBytes(16).toString("hex")}.age`;
