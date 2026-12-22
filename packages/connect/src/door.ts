// Finding the door (§5.1): the two well-known documents, the last door chosen, and a picker.
import { ConnectError } from "./errors.ts";

/** The parts of RFC 8414 authorization-server metadata the SDK reads. */
export interface DoorMetadata {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  registration_endpoint?: string;
  revocation_endpoint?: string;
  code_challenge_methods_supported?: string[];
  /** Slice 4: the door takes an https app manifest URL as a client_id (no registration). */
  client_id_metadata_document_supported?: boolean;
  /** RFC 9207: the redirect carries `iss`. */
  authorization_response_iss_parameter_supported?: boolean;
}

/** `/.well-known/parachute-account`: which door this is. Used only to show the choice honestly. */
export interface DoorAccount {
  door?: string;
  account_endpoint?: string;
  vault_url_template?: string;
  [k: string]: unknown;
}

export interface Door {
  /** The address the person chose, as an origin (https://parachute.example). */
  url: string;
  metadata: DoorMetadata;
  account: DoorAccount | null;
}

/** "parachute.example", "box.tail1234.ts.net", "localhost:1939" → an origin. https unless it is loopback. */
export function doorOrigin(input: string): string {
  let s = input.trim();
  if (!s) throw new ConnectError("bad_door", "Type the address of your Parachute");
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) {
    const authority = s.split("/")[0]!;
    const host = authority.startsWith("[") ? authority.slice(0, authority.indexOf("]") + 1) : authority.split(":")[0]!;
    s = `${isLoopback(host) ? "http" : "https"}://${s}`;
  }
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    throw new ConnectError("bad_door", `"${input}" is not an address`);
  }
  if (u.protocol !== "https:" && !(u.protocol === "http:" && isLoopback(u.hostname))) {
    throw new ConnectError("bad_door", "A Parachute address must be https (or http on this computer)");
  }
  if (u.username || u.password) throw new ConnectError("bad_door", "A Parachute address has no user or password in it");
  return u.origin;
}

export function isLoopback(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, "").toLowerCase();
  return h === "localhost" || h.endsWith(".localhost") || h === "::1" || /^127\.\d+\.\d+\.\d+$/.test(h);
}

/** Fetch both documents. Refuses metadata whose issuer isn't the door asked, or that doesn't offer PKCE S256. */
export async function discover(door: string, f: typeof fetch): Promise<Door> {
  const url = doorOrigin(door);
  const [as, account] = await Promise.all([
    getJSON<DoorMetadata>(f, `${url}/.well-known/oauth-authorization-server`),
    getJSON<DoorAccount>(f, `${url}/.well-known/parachute-account`).catch(() => null),
  ]);
  if (!as || typeof as.issuer !== "string" || !parses(as.issuer)) throw new ConnectError("not_a_door", `${url} is not a Parachute (no OAuth metadata)`);
  // RFC 8414 §3.3: the issuer must be the address asked. A hub behind a path keeps its issuer's path.
  if (as.issuer.replace(/\/+$/, "") !== url && new URL(as.issuer).origin !== url) {
    throw new ConnectError("issuer_mismatch", `${url} says its issuer is ${as.issuer}`);
  }
  for (const k of ["authorization_endpoint", "token_endpoint"] as const) {
    if (typeof as[k] !== "string") throw new ConnectError("not_a_door", `${url}: metadata has no ${k}`);
  }
  if (as.code_challenge_methods_supported && !as.code_challenge_methods_supported.includes("S256")) {
    throw new ConnectError("not_a_door", `${url} doesn't offer PKCE S256`);
  }
  return { url, metadata: as, account };
}

// Not URL.canParse: Safari before 17 lacks it.
function parses(u: string): boolean {
  try {
    return !!new URL(u);
  } catch {
    return false;
  }
}

async function getJSON<T>(f: typeof fetch, url: string): Promise<T> {
  let r: Response;
  try {
    r = await f(url, { headers: { accept: "application/json" } });
  } catch (e) {
    throw new ConnectError("unreachable", `Couldn't reach ${new URL(url).origin}: ${(e as Error).message}`);
  }
  if (!r.ok) throw new ConnectError("not_a_door", `${url} answered ${r.status}`, r.status);
  try {
    return (await r.json()) as T;
  } catch {
    throw new ConnectError("not_a_door", `${url} isn't JSON`);
  }
}
