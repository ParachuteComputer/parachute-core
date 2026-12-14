/**
 * Web Push crypto for the hub as a push sender (T-668 Phase 2.3), on Web Crypto only:
 *
 *   - `sealWebPush`: RFC 8291 message encryption in the RFC 8188 `aes128gcm` content coding. One record. By default
 *     the record is padded so every push is exactly {@link SEALED_PUSH_BYTES} (1,638) bytes on the wire: an 86-byte
 *     header, 1,536 bytes of plaintext + delimiter + zero padding, and the 16-byte GCM tag. A push service (and anyone
 *     watching it) learns nothing from the length. `pad: null` writes no padding, which reproduces RFC 8291
 *     Appendix A byte for byte.
 *   - `openWebPush`: the receiving side, for tests and a self-hosted receiver.
 *   - `signVapidJwt`: the RFC 8292 VAPID ES256 JWT for the `Authorization: vapid t=…, k=…` header.
 *   - P-256 helpers: generate a VAPID key, check that a subscription's `p256dh` is a point on the curve.
 */

/** Web Crypto wants an ArrayBuffer-backed view; ours always are. */
const bs = (u: Uint8Array) => u as unknown as NodeJS.BufferSource;

const enc = new TextEncoder();
const subtle = globalThis.crypto.subtle;

/** Every push the hub sends is this many bytes: 86 header + 1,536 record + 16 tag. */
export const SEALED_PUSH_BYTES = 1638;
/** Plaintext plus the 0x02 delimiter plus padding, in the default (padded) record. */
export const PADDED_RECORD_BYTES = 1536;
/** The longest plaintext a padded push holds (one byte goes to the delimiter). */
export const MAX_PUSH_PLAINTEXT = PADDED_RECORD_BYTES - 1;
/** The record size (`rs`) written in the header. RFC 8291 uses 4096; one record of ours is always shorter. */
export const RECORD_SIZE = 4096;

export function b64urlEncode(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

/** Strict base64url (no padding, no `+/`): null when `s` isn't exactly that. */
export function b64urlDecode(s: string): Uint8Array | null {
  if (typeof s !== "string" || !/^[A-Za-z0-9_-]*$/.test(s)) return null;
  const out = new Uint8Array(Buffer.from(s, "base64url"));
  // Reject non-canonical encodings (trailing bits set): they decode, but re-encode differently.
  return b64urlEncode(out) === s ? out : null;
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

async function hmac(key: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
  const k = await subtle.importKey("raw", bs(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await subtle.sign("HMAC", k, bs(data)));
}

/** HKDF (RFC 5869) with SHA-256, for outputs up to 32 bytes (one expand block), which is all RFC 8291 needs. */
async function hkdf(salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, length: number): Promise<Uint8Array> {
  const prk = await hmac(salt, ikm);
  const t = await hmac(prk, concat(info, new Uint8Array([1])));
  return t.slice(0, length);
}

/** A P-256 public key in uncompressed form (65 bytes, 0x04 || X || Y) as a Web Crypto ECDH key. Throws if not on the curve. */
async function importP256Public(raw: Uint8Array, usage: "ECDH" | "ECDSA"): Promise<CryptoKey> {
  const alg = usage === "ECDH" ? { name: "ECDH", namedCurve: "P-256" } : { name: "ECDSA", namedCurve: "P-256" };
  return subtle.importKey("raw", bs(raw), alg, true, usage === "ECDH" ? [] : ["verify"]);
}

/** Whether `raw` is a valid uncompressed P-256 point (65 bytes, 0x04 prefix, on the curve). */
export async function isP256Point(raw: Uint8Array | null): Promise<boolean> {
  if (!raw || raw.length !== 65 || raw[0] !== 0x04) return false;
  try {
    await importP256Public(raw, "ECDH");
    return true;
  } catch {
    return false;
  }
}

/** A P-256 private key from its raw scalar `d` and the uncompressed public point. */
async function importP256Private(d: Uint8Array, pub: Uint8Array, usage: "ECDH" | "ECDSA"): Promise<CryptoKey> {
  const jwk = {
    kty: "EC",
    crv: "P-256",
    d: b64urlEncode(d),
    x: b64urlEncode(pub.slice(1, 33)),
    y: b64urlEncode(pub.slice(33, 65)),
    ext: true,
  };
  const alg = usage === "ECDH" ? { name: "ECDH", namedCurve: "P-256" } : { name: "ECDSA", namedCurve: "P-256" };
  return subtle.importKey("jwk", jwk, alg, true, usage === "ECDH" ? ["deriveBits"] : ["sign"]);
}

export interface P256KeyPair {
  /** Uncompressed public point, 65 bytes. */
  publicKey: Uint8Array;
  /** Private scalar, 32 bytes. */
  privateKey: Uint8Array;
}

/** A fresh P-256 key pair (raw bytes), for a VAPID signing key or a sender's ephemeral key. */
export async function generateP256(): Promise<P256KeyPair> {
  const kp = (await subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
  const publicKey = new Uint8Array(await subtle.exportKey("raw", kp.publicKey));
  const jwk = await subtle.exportKey("jwk", kp.privateKey);
  return { publicKey, privateKey: b64urlDecode(jwk.d!)! };
}

async function ecdh(privateKey: Uint8Array, publicKey: Uint8Array, peer: Uint8Array): Promise<Uint8Array> {
  const priv = await importP256Private(privateKey, publicKey, "ECDH");
  const peerKey = await importP256Public(peer, "ECDH");
  return new Uint8Array(await subtle.deriveBits({ name: "ECDH", public: peerKey }, priv, 256));
}

async function contentKeys(
  ecdhSecret: Uint8Array,
  authSecret: Uint8Array,
  uaPublic: Uint8Array,
  asPublic: Uint8Array,
  salt: Uint8Array,
): Promise<{ cek: Uint8Array; nonce: Uint8Array }> {
  const keyInfo = concat(enc.encode("WebPush: info\0"), uaPublic, asPublic);
  const ikm = await hkdf(authSecret, ecdhSecret, keyInfo, 32);
  const cek = await hkdf(salt, ikm, enc.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, enc.encode("Content-Encoding: nonce\0"), 12);
  return { cek, nonce };
}

export interface SealOptions {
  /** The subscription's `p256dh`: the user agent's public key, 65 bytes. */
  uaPublic: Uint8Array;
  /** The subscription's `auth` secret, 16 bytes. */
  authSecret: Uint8Array;
  /**
   * Total record plaintext length (plaintext + delimiter + zero padding). Default {@link PADDED_RECORD_BYTES}, so the
   * push is {@link SEALED_PUSH_BYTES} bytes. `null`: no padding (RFC 8291 Appendix A).
   */
  pad?: number | null;
  /** Fixed salt (16 bytes): tests only. Default random. */
  salt?: Uint8Array;
  /** Fixed sender key pair: tests only. Default a fresh ephemeral pair per message. */
  sender?: P256KeyPair;
}

export class PushTooLargeError extends Error {
  constructor(bytes: number, max: number) {
    super(`push plaintext is ${bytes} bytes; at most ${max} fit`);
    this.name = "PushTooLargeError";
  }
}

/** Seal `plaintext` for one subscription (RFC 8291, `aes128gcm`, one record). */
export async function sealWebPush(plaintext: Uint8Array, opts: SealOptions): Promise<Uint8Array> {
  if (opts.authSecret.length !== 16) throw new Error("auth secret must be 16 bytes");
  if (!(await isP256Point(opts.uaPublic))) throw new Error("p256dh is not a P-256 point");
  const pad = opts.pad === undefined ? PADDED_RECORD_BYTES : opts.pad;
  const recordLen = pad === null ? plaintext.length + 1 : pad;
  if (plaintext.length + 1 > recordLen) throw new PushTooLargeError(plaintext.length, recordLen - 1);
  const salt = opts.salt ?? crypto.getRandomValues(new Uint8Array(16));
  const sender = opts.sender ?? (await generateP256());
  const secret = await ecdh(sender.privateKey, sender.publicKey, opts.uaPublic);
  const { cek, nonce } = await contentKeys(secret, opts.authSecret, opts.uaPublic, sender.publicKey, salt);
  const record = new Uint8Array(recordLen);
  record.set(plaintext, 0);
  record[plaintext.length] = 0x02; // last-record delimiter; the rest stays zero (padding)
  const key = await subtle.importKey("raw", bs(cek), { name: "AES-GCM" }, false, ["encrypt"]);
  const sealed = new Uint8Array(await subtle.encrypt({ name: "AES-GCM", iv: bs(nonce), tagLength: 128 }, key, bs(record)));
  const header = new Uint8Array(16 + 4 + 1 + 65);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, RECORD_SIZE);
  header[20] = 65;
  header.set(sender.publicKey, 21);
  return concat(header, sealed);
}

/** Open a sealed push with the subscription's private key (the receiving side). Throws on any fault. */
export async function openWebPush(body: Uint8Array, ua: { publicKey: Uint8Array; privateKey: Uint8Array; authSecret: Uint8Array }): Promise<Uint8Array> {
  if (body.length < 21 + 65 + 17) throw new Error("too short");
  const salt = body.slice(0, 16);
  const idlen = body[20]!;
  if (idlen !== 65) throw new Error("keyid must be the 65-byte sender key");
  const asPublic = body.slice(21, 86);
  const secret = await ecdh(ua.privateKey, ua.publicKey, asPublic);
  const { cek, nonce } = await contentKeys(secret, ua.authSecret, ua.publicKey, asPublic, salt);
  const key = await subtle.importKey("raw", bs(cek), { name: "AES-GCM" }, false, ["decrypt"]);
  const record = new Uint8Array(await subtle.decrypt({ name: "AES-GCM", iv: bs(nonce), tagLength: 128 }, key, bs(body.slice(86))));
  let end = record.length - 1;
  while (end >= 0 && record[end] === 0) end--;
  if (end < 0 || record[end] !== 0x02) throw new Error("no last-record delimiter");
  return record.slice(0, end);
}

/**
 * The VAPID JWT (RFC 8292 §2): ES256 over `{aud, exp, sub}`. `aud` is the push service's origin; `exp` at most 24h
 * ahead (we use 12h); `sub` a contact (`mailto:` or the hub's https origin).
 */
export async function signVapidJwt(
  key: P256KeyPair,
  claims: { aud: string; sub: string; exp: number },
): Promise<string> {
  const header = b64urlEncode(enc.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const payload = b64urlEncode(enc.encode(JSON.stringify({ aud: claims.aud, exp: claims.exp, sub: claims.sub })));
  const signingInput = `${header}.${payload}`;
  const priv = await importP256Private(key.privateKey, key.publicKey, "ECDSA");
  // Web Crypto's ECDSA signature is r || s (IEEE P1363), which is what JWS ES256 wants.
  const sig = new Uint8Array(await subtle.sign({ name: "ECDSA", hash: "SHA-256" }, priv, enc.encode(signingInput)));
  return `${signingInput}.${b64urlEncode(sig)}`;
}

/** The `Authorization` header value for a VAPID-signed push. */
export async function vapidAuthorization(key: P256KeyPair, endpoint: string, sub: string, now = Date.now()): Promise<string> {
  const aud = new URL(endpoint).origin;
  const jwt = await signVapidJwt(key, { aud, sub, exp: Math.floor(now / 1000) + 12 * 3600 });
  return `vapid t=${jwt}, k=${b64urlEncode(key.publicKey)}`;
}

/** Verify a VAPID JWT against its public key (for tests and receivers). Returns the claims, or null. */
export async function verifyVapidJwt(jwt: string, publicKey: Uint8Array): Promise<{ aud: string; exp: number; sub: string } | null> {
  const parts = jwt.split(".");
  if (parts.length !== 3) return null;
  const sig = b64urlDecode(parts[2]!);
  if (!sig) return null;
  const pub = await importP256Public(publicKey, "ECDSA");
  const ok = await subtle.verify({ name: "ECDSA", hash: "SHA-256" }, pub, bs(sig), enc.encode(`${parts[0]}.${parts[1]}`));
  if (!ok) return null;
  return JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8"));
}

/**
 * Cut a string to at most `maxBytes` of UTF-8 without splitting a character (by code point, so a surrogate pair is
 * never halved). Returns the string unchanged when it fits.
 */
export function cutUtf8(s: string, maxBytes: number): string {
  if (enc.encode(s).length <= maxBytes) return s;
  let out = "";
  let used = 0;
  for (const ch of s) {
    const n = enc.encode(ch).length;
    if (used + n > maxBytes) break;
    out += ch;
    used += n;
  }
  return out;
}
