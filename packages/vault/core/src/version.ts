import pkg from "../../package.json" with { type: "json" };

/** Parachute's version (packages/vault/package.json, which every package of a release carries alike: RELEASING.md),
 *  for MCP `serverInfo.version`. Core is no package of its own (core/package.json is private, 0.1.0), so it reads the
 *  vault's. */
export const PARACHUTE_VERSION: string = pkg.version;
