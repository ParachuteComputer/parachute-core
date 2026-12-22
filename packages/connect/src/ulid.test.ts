import { describe, expect, test } from "bun:test";
import { isUlid, ulid, ulidTime } from "./ulid.ts";

describe("ulid", () => {
  test("the spec's own vector: time 1469918176385 encodes as 01ARYZ6S41", () => {
    // github.com/ulid/spec: 01ARYZ6S41 is the time part for 1469918176385 ms.
    const id = ulid(1469918176385, (n) => new Uint8Array(n));
    expect(id).toBe("01ARYZ6S410000000000000000");
    expect(ulidTime(id)).toBe(1469918176385);
  });

  test("80 random bits fill the last 16 characters, most significant bit first", () => {
    const ones = ulid(0, (n) => new Uint8Array(n).fill(0xff));
    expect(ones).toBe("0000000000ZZZZZZZZZZZZZZZZ");
    const one = ulid(0, (n) => Object.assign(new Uint8Array(n), { [n - 1]: 1 }));
    expect(one).toBe("00000000000000000000000001");
  });

  test("26 Crockford characters, sortable by time, different every call", () => {
    const a = ulid(1_700_000_000_000);
    const b = ulid(1_700_000_000_001);
    expect(a).toHaveLength(26);
    expect(isUlid(a)).toBe(true);
    expect(a < b).toBe(true);
    expect(new Set(Array.from({ length: 1000 }, () => ulid())).size).toBe(1000);
    for (const bad of ["01ARYZ6S41000000000000000I", "81ARYZ6S410000000000000000", "short"]) expect(isUlid(bad)).toBe(false);
  });

  test("a time past 48 bits is refused", () => {
    expect(() => ulid(2 ** 48)).toThrow(RangeError);
  });
});
