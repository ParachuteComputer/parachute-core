/**
 * Portable REST primitives for the Parachute vault engine (T-700 Pass 2 K-1a).
 *
 * No file in this folder imports a Node/Bun built-in or anything outside
 * `packages/vault/core/src/` directly; `boundary.test.ts` enforces that. The
 * engine files they import still carry `bun:sqlite` / `node:*` imports of their
 * own (as all of core does today); those are not checked here.
 */

export * from "./host.js";
export * from "./json.js";
export * from "./parse.js";
export * from "./scope.js";
