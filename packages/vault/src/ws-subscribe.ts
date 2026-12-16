/**
 * Live-query WebSocket helpers — thin box re-export over the shared,
 * `workerd`-safe live engine in `packages/vault/core/src/live/query.ts`
 * (T-700 Pass 2 PR K-4).
 *
 * Keeps every existing box import path and symbol intact while both the
 * self-hosted box (Bun) and Parachute Cloud (Durable Objects) run the single
 * implementation in `core/src/live/`.
 */
export {
  MAX_WS_SUBSCRIPTIONS,
  WS_AUTH_DEADLINE_MS,
  WS_REVALIDATE_MS,
  SNAPSHOT_CHUNK_BYTES,
  SNAPSHOT_CHUNK_MAX_NOTES,
  MAX_FULL_SNAPSHOT_RECORDS,
  WS_CLOSE,
  SNAPSHOT_NONE_FRAME,
  validateWsSubscribeQuery,
  parseSubscribeQuery,
  subscriptionCapResponse,
  urlFromQuery,
  buildSnapshotFrames,
  parseClientMessage,
  vaultVerbRank,
  sameTagScope,
  type BuildSnapshotFramesOptions,
  type ParsedClientMessage,
  type SnapshotMode,
  type ValidatedSubscribeQuery,
} from "../core/src/live/query.ts";
