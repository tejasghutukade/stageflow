import type { StageBrowserOwners } from "../browser/stageBrowserEnv.js";
import { storedRunOwnerResolver } from "../browser/ownerScope.js";
import type { OwnerScope } from "../owner/ownerScope.js";
import type { RunStore } from "../runstore/port.js";
import { runNotFoundMessage } from "../owner/runOwner.js";

/**
 * Browser owners for a Host process: a run's scope is the owner stored on it. `entryOwner` is the
 * owner of the entry point (the Host's owner when no run is involved).
 */
export function storedBrowserOwners(store: Pick<RunStore, "readRunOwnerAllOwners">, entryOwner: OwnerScope): StageBrowserOwners {
  return {
    entryOwner,
    ownerScope: storedRunOwnerResolver(async (runId) => {
      const owner = await store.readRunOwnerAllOwners(runId);
      if (owner === undefined) throw new Error(runNotFoundMessage(runId));
      return owner.id;
    }, entryOwner),
  };
}
