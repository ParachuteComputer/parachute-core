/**
 * Box wrapper over `core/src/rest/records.ts` (T-700 Pass 2 K-1b).
 *
 * Preserves the exact exported `handleRecordsRest` signature so every box
 * caller (`routing.ts`) and test runs unedited.
 */

import type { RecordsRoute } from "../core/src/rest-records.ts";
import type { Store } from "../core/src/types.ts";
import type { TagScopeCtx } from "../core/src/rest/host.ts";
import { handleRecordsRest as handleRecordsRestCore } from "../core/src/rest/records.ts";

/**
 * Answer a `/api/records…` or `/api/types…` request through `run` (the twin's handler, given the twin request).
 * `apiBase` is `/vault/<v>/api`.
 */
export async function handleRecordsRest(
  req: Request,
  route: RecordsRoute,
  apiBase: string,
  store: Store,
  tagScope: TagScopeCtx,
  run: (twin: Request) => Promise<Response>,
): Promise<Response> {
  return handleRecordsRestCore(req, route, apiBase, { store, tagScope }, run);
}
