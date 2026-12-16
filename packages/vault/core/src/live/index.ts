/**
 * Shared, `workerd`-safe live-subscription engine for Parachute vaults
 * (T-700 Pass 2 PR K-4).
 *
 * No file in this folder imports a Node/Bun built-in, uses Node/Bun globals,
 * or imports outside `packages/vault/core/src/` directly; `boundary.test.ts`
 * enforces that. Both the self-hosted box (Bun) and Parachute Cloud (Cloudflare
 * Durable Objects) share this single engine behind {@link LiveSink}.
 */

export * from "./sink.js";
export * from "./query.js";
export * from "./snapshot.js";
export * from "./fanout.js";
export {
  buildLiveMatcher,
  unsupportedSubscriptionReason,
  type LiveMatcher,
} from "../live-match.js";
export {
  listMatchingNoteIds,
  type NoteIdVisibility,
} from "../notes.js";
