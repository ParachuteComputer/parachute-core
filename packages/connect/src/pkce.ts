// PKCE (RFC 7636), S256 only: the door requires it (hub oauth-handlers: code_challenge is required, S256 only).
import { randomBytes } from "./ulid.ts";

export function base64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** A random string of `bytes` bytes of entropy, base64url (32 bytes → 43 characters, inside RFC 7636's 43-128). */
export function randomToken(bytes = 32): string {
  return base64url(randomBytes(bytes));
}

/** BASE64URL(SHA256(ASCII(verifier))). */
export async function s256(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return base64url(new Uint8Array(digest));
}
