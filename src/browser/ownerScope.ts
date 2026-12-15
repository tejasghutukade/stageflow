import { getRequestOwner } from "../owner/context.js";
import { ownerScope, type OwnerScope } from "../owner/ownerScope.js";

export type RunOwnerRef = { runId: string };

/** Maps a run to the owner its profiles, leases, audit records, sandboxes and live view belong to. */
export type OwnerScopeResolver = (run?: RunOwnerRef) => OwnerScope | Promise<OwnerScope>;

/**
 * Resolves a run to the owner stored on it. With no run it answers the entry point's owner.
 * The lookup is injected so browser code never imports the run store.
 */
export function storedRunOwnerResolver(
  lookup: (runId: string) => Promise<string>,
  entryOwner: OwnerScope,
): OwnerScopeResolver {
  return async (run) => (run ? ownerScope(await lookup(run.runId)) : entryOwner);
}

/**
 * The scope string browser modules take. The Host wires the resolver; a support without one (tests, library use)
 * takes the owner of the work in progress.
 */
export async function runOwnerScope(
  support: { ownerScope?: OwnerScopeResolver },
  run?: RunOwnerRef,
): Promise<string> {
  return (await (support.ownerScope ?? getRequestOwner)(run)).id;
}
