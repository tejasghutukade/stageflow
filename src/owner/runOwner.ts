import type { RunStore } from "../runstore/port.js";
import type { OwnerScope } from "./ownerScope.js";

/**
 * True when the run exists and another owner started it, so a route or tool can answer "not found" before
 * its own checks (such as a live-view ticket) tell the two apart. A missing run is not hidden: the caller's
 * own lookup answers it, so another owner's run and no run at all look the same. A store failure is
 * rethrown, so the check never lets a request through on an error.
 */
export async function runHiddenFrom(
  store: Pick<RunStore, "readRunOwnerAllOwners">,
  runId: string,
  owner: OwnerScope,
): Promise<boolean> {
  const stored = await store.readRunOwnerAllOwners(runId);
  return stored !== undefined && stored.id !== owner.id;
}

export function runNotFoundMessage(runId: string): string {
  return `Run not found: ${runId}`;
}
