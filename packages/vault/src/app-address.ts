/**
 * Where this box's person opens the Parachute app in a browser: the box's **app address** (T-476, core/src/app-links.ts).
 * A write's reply and the connect-time brief build their links on it.
 *
 *   1. `PARACHUTE_APP_ORIGIN` (parachute.yaml `server.app_origin`): an origin, or `none` for no links at all;
 *   2. the hub's own origin, when the hub serves the Parachute app at its front page and knows its public origin;
 *   3. none: this box has no web app, and says so.
 *
 * (2) is asked of the hub each time (its root mode can change while it runs). Only `parachute-core serve` with the
 * vault inside the process can ask; a vault started as a child has (1) and (3).
 */
import { appOrigin } from "../core/src/app-links.ts";

export const APP_ORIGIN_ENV = "PARACHUTE_APP_ORIGIN";

let appAtRoot: (() => boolean) | null = null;
/** The hub's answer to "do you serve the Parachute app at your front page?" (packages/cli/src/serve.ts sets it). */
export function setAppAtRootProbe(probe: (() => boolean) | null): void {
  appAtRoot = probe;
}

let warned: string | null = null;
export function resolveAppOrigin(
  hub: { hubOrigin: string; hubOriginKnown: boolean },
  env: Record<string, string | undefined> = process.env,
): string | null {
  const raw = env[APP_ORIGIN_ENV]?.trim();
  if (raw) {
    if (raw.toLowerCase() === "none") return null;
    const origin = appOrigin(raw);
    if (!origin && warned !== raw) {
      warned = raw;
      console.warn(`[vault] ${APP_ORIGIN_ENV}="${raw.slice(0, 80)}" is not an origin (https://host[:port], no path): no app links are given.`);
    }
    return origin;
  }
  let served = false;
  try {
    served = !!appAtRoot?.();
  } catch {
    served = false;
  }
  return served && hub.hubOriginKnown ? appOrigin(hub.hubOrigin) : null;
}
