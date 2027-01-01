import type { RunStore } from "../runstore/port.js";
import type { OwnerScope } from "./ownerScope.js";

/** The ids among `runIds` that are `owner`'s runs, in the same order. A run that cannot be read is left out. */
export async function ownRunIds(store: Pick<RunStore, "readRunMeta">, owner: OwnerScope, runIds: readonly string[]): Promise<string[]> {
  const own = await Promise.all(
    runIds.map((runId) =>
      store.readRunMeta(owner, runId).then(
        (meta) => meta.ownerScope === owner.id,
        () => false,
      ),
    ),
  );
  return runIds.filter((_, index) => own[index]);
}
