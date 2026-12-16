import pkg from "../package.json" with { type: "json" };

/** Parachute's version, for MCP `serverInfo.version` and the REST docs links. Read from core's own package.json
 *  (packages/vault/core/package.json), never from a manifest above core: a host that installs core alone (Cloud
 *  copies packages/vault/core and nothing else) has no parent package.json to read. Core's manifest carries the
 *  release's version like the others; scripts/release-plan.ts (VERSION_MANIFESTS) refuses a release that misses it. */
export const PARACHUTE_VERSION: string = pkg.version;
