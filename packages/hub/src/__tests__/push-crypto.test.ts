/**
 * The hub's Web Push sealer (T-668 Phase 2.3): RFC 8291 Appendix A byte for byte, the fixed 1,638-byte padded push,
 * and a VAPID JWT that verifies with node:crypto (an implementation that isn't ours).
 */
import { describe, expect, test } from "bun:test";
import { createPublicKey, verify as nodeVerify } from "node:crypto";
import {
  b64urlDecode,
  b64urlEncode,
  cutUtf8,
  generateP256,
  isP256Point,
  MAX_PUSH_PLAINTEXT,
  openWebPush,
  PushTooLargeError,
  SEALED_PUSH_BYTES,
  sealWebPush,
  signVapidJwt,
} from "../push-crypto.ts";

const d = (s: string) => b64urlDecode(s)!;

// RFC 8291 Appendix A.
const A = {
  plaintext: "When I grow up, I want to be a watermelon",
  asPublic: "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8",
  asPrivate: "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw",
  uaPublic: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
  uaPrivate: "q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94",
  salt: "DGv6ra1nlYgDCS1FRnbzlw",
  authSecret: "BTBZMqHH6r4Tts7J_aSIgg",
  result:
    "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
};

describe("sealWebPush", () => {
  test("pad: null reproduces RFC 8291 Appendix A byte for byte", async () => {
    const out = await sealWebPush(new TextEncoder().encode(A.plaintext), {
      uaPublic: d(A.uaPublic),
      authSecret: d(A.authSecret),
      salt: d(A.salt),
      sender: { publicKey: d(A.asPublic), privateKey: d(A.asPrivate) },
      pad: null,
    });
    expect(b64urlEncode(out)).toBe(A.result);
    const opened = await openWebPush(out, { publicKey: d(A.uaPublic), privateKey: d(A.uaPrivate), authSecret: d(A.authSecret) });
    expect(new TextDecoder().decode(opened)).toBe(A.plaintext);
  });

  test("by default every push is exactly 1,638 bytes, from 0 bytes up to the 1,535-byte limit", async () => {
    const ua = await generateP256();
    const authSecret = crypto.getRandomValues(new Uint8Array(16));
    for (const n of [0, 1, 200, MAX_PUSH_PLAINTEXT]) {
      const pt = new Uint8Array(n).fill(0x61);
      const out = await sealWebPush(pt, { uaPublic: ua.publicKey, authSecret });
      expect(out.length).toBe(SEALED_PUSH_BYTES);
      expect(await openWebPush(out, { ...ua, authSecret })).toEqual(pt);
    }
    await expect(sealWebPush(new Uint8Array(MAX_PUSH_PLAINTEXT + 1), { uaPublic: ua.publicKey, authSecret })).rejects.toBeInstanceOf(PushTooLargeError);
  });

  test("refuses a p256dh that is not a point on the curve", async () => {
    const bad = new Uint8Array(65);
    bad[0] = 4;
    expect(await isP256Point(bad)).toBe(false);
    expect(await isP256Point(d(A.uaPublic))).toBe(true);
    await expect(sealWebPush(new Uint8Array(1), { uaPublic: bad, authSecret: new Uint8Array(16) })).rejects.toThrow();
  });
});

describe("VAPID", () => {
  test("the ES256 JWT verifies with node:crypto against the published key", async () => {
    const key = await generateP256();
    const jwt = await signVapidJwt(key, { aud: "https://push.example.test", sub: "mailto:owner@example.test", exp: 1_900_000_000 });
    const [h, p, s] = jwt.split(".");
    expect(JSON.parse(Buffer.from(h!, "base64url").toString())).toEqual({ typ: "JWT", alg: "ES256" });
    expect(JSON.parse(Buffer.from(p!, "base64url").toString())).toEqual({ aud: "https://push.example.test", exp: 1_900_000_000, sub: "mailto:owner@example.test" });
    const pub = createPublicKey({
      key: { kty: "EC", crv: "P-256", x: b64urlEncode(key.publicKey.slice(1, 33)), y: b64urlEncode(key.publicKey.slice(33)) },
      format: "jwk",
    });
    const ok = nodeVerify("sha256", Buffer.from(`${h}.${p}`), { key: pub, dsaEncoding: "ieee-p1363" }, Buffer.from(s!, "base64url"));
    expect(ok).toBe(true);
  });
});

test("cutUtf8 never splits a character", () => {
  expect(cutUtf8("héllo", 2)).toBe("h");
  expect(cutUtf8("a😀b", 4)).toBe("a");
  expect(cutUtf8("a😀b", 5)).toBe("a😀");
  expect(cutUtf8("short", 100)).toBe("short");
});
