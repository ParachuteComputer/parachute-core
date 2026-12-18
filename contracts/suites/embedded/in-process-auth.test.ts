// embedded/in-process-auth (T-1003): in `parachute serve`, where the hub and the vault share one process, the vault
// reads the hub's keys and revocation list from the hub itself, never over HTTP. A fetch to its own process could
// stall behind a long write until it timed out, and valid tokens then got 401 (seen live on 0.9.1-pre.2).
//   - PARACHUTE_HUB_JWKS_ORIGIN points at a trap that answers 503: a hub token still reads (200), the same token
//     after `auth revoke-token` is refused (401), and nothing reaches the trap.
// The child build (a vault process the hub starts) fetches over HTTP by design, so there the contract only says the
// trap is what it asked.
import { describe, expect, test } from "bun:test";
import { inOwnNetwork, must } from "./_lib.ts";

describe("embedded/in-process-auth", () => {
  test(
    "box: the vault in `parachute serve` verifies and revokes hub tokens without fetching keys or revocations over HTTP",
    async () => {
      const r = await inOwnNetwork("box-keys.run.ts");
      if (r.processModel === "child") {
        must(r.hits.length > 0, "child build: the vault child never asked PARACHUTE_HUB_JWKS_ORIGIN for keys");
        return;
      }
      must(r.before.status === 200, `a valid hub token was refused: HTTP ${r.before.status} ${r.before.body}`);
      must(r.after.status === 401, `a revoked hub token got HTTP ${r.after.status} ${r.after.body}, want 401`);
      expect(r.hits).toEqual([]);
    },
    240_000,
  );
});
