import { join } from "node:path";
import { readEmbeddedState } from "./embedded-home.ts";
import { readExposeState } from "./expose-state.ts";
import { recordedHubPort } from "./hub-control.ts";
import { deriveHubOrigin } from "./hub-origin.ts";

/**
 * Resolve the hub origin used as `iss` for operator-minted tokens (the CLI mint
 * paths: `auth mint-token`, `auth revoke-token`, `surface token …`). Mirrors
 * `lifecycle.resolveHubOrigin`'s order, but falls back to the loopback hub port
 * ({@link recordedHubPort}: the running hub's, else parachute.yaml server.port, else 1939)
 * instead of `undefined`: operator-minted tokens MUST carry an issuer, and before
 * any expose the loopback origin is what services validate against.
 *
 * Hoisted out of `commands/auth.ts` so every operator-mint surface resolves the
 * issuer identically — a divergence here would mint tokens whose `iss` fails the
 * resource server's strict check even when scopes match.
 */
export function resolveHubIssuer(override: string | undefined, configDir: string): string {
  // Fix 1 (v0.8 PLAN §2.3): PARACHUTE_HUB_ORIGIN names the issuer, before hub/run/hub.port and :1939.
  override ??= process.env.PARACHUTE_HUB_ORIGIN;
  if (override) {
    const fromOverride = deriveHubOrigin({ override });
    if (fromOverride) return fromOverride;
  }
  // An embedded home (v0.8 PLAN §3): the issuer `serve --embedded` decided on its latest start, never expose-state
  // or hub/run/hub.port.
  const embedded = readEmbeddedState(configDir);
  if (embedded) return embedded.issuer;
  const state = readExposeState(join(configDir, "expose-state.json"));
  if (state?.hubOrigin) return state.hubOrigin;
  const exposeFqdn = state?.canonicalFqdn;
  // The loopback port is the running hub's, else parachute.yaml's server.port, else 1939, so a
  // token minted for a hub on another port carries the issuer that hub stamps and checks (T-700 R2-P1-09).
  const port = recordedHubPort(configDir);
  return deriveHubOrigin({ exposeFqdn, hubPort: port }) ?? `http://127.0.0.1:${port}`;
}
