import { expect, test } from "bun:test";
import { base64url, randomToken, s256 } from "./pkce.ts";

test("S256 matches RFC 7636 appendix B", async () => {
  expect(await s256("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")).toBe("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
});

test("a verifier is 43 base64url characters of fresh randomness", () => {
  const v = randomToken();
  expect(v).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(randomToken()).not.toBe(v);
});

test("base64url has no padding or +/", () => {
  expect(base64url(new Uint8Array([0xfb, 0xff, 0xfe]))).toBe("-__-");
});
