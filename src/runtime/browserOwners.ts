import type { StageBrowserOwners } from "../browser/stageBrowserEnv.js";
import { storedRunOwnerResolver } from "../browser/ownerScope.js";
import type { OwnerScope } from "../owner/ownerScope.js";
import type { RunStore } from "../runstore/port.js";

/**
 * Browser owners for a Host process: a run's scope is the owner stored on it. `entryOwner` is the
 * owner of the entry point (the Host's owner when no run is involved).
 */
export function storedBrowserOwners(store: Pick<RunStore, "readRunMeta">, entryOwner: OwnerScope): StageBrowserOwners {
  return {
    entryOwner,
    ownerScope: storedRunOwnerResolver(async (runId) => (await store.readRunMeta(runId)).ownerScope, entryOwner),
  };
}
