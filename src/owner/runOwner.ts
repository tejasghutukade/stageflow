import type { RunStore } from "../runstore/port.js";
import type { OwnerScope } from "./ownerScope.js";

/**
 * True when the run exists and another owner started it. A missing run is not hidden: the caller's own
 * lookup answers it, so another owner's run and no run at all look the same. Any other store failure is
 * rethrown, so the check never lets a request through on an error.
 */
export async function runHiddenFrom(
  store: Pick<RunStore, "readRunMeta">,
  runId: string,
  owner: OwnerScope,
): Promise<boolean> {
  let stored: string;
  try {
    stored = (await store.readRunMeta(owner, runId)).ownerScope;
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Run not found")) return false;
    throw error;
  }
  return stored !== owner.id;
}

export function runNotFoundMessage(runId: string): string {
  return `Run not found: ${runId}`;
}
