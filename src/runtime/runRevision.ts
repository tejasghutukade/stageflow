import { Effect } from "effect";
import type { PipelineRevision, RevisionSources } from "../catalog/revision.js";
import { runEffect } from "../effect/runEffect.js";
import { ownerScope } from "../owner/ownerScope.js";
import type { RunMeta, RunStore } from "../runstore/port.js";
import { defineErrorTag } from "../effect/errorTag.js";

export const RUN_REVISION_MISSING = "RUN_REVISION_MISSING";

export class RunRevisionMissingError extends Error {
  declare readonly _tag: "RunRevisionMissingError";
  readonly code = RUN_REVISION_MISSING;

  constructor(runId: string, hash: string) {
    super(`${RUN_REVISION_MISSING}: run ${runId} is pinned to catalog revision ${hash}, which is not in the store`);
    this.name = "RunRevisionMissingError";
  }
}

defineErrorTag(RunRevisionMissingError, "RunRevisionMissingError");

/** The revision a run is pinned to, or undefined for a run that has none. Never reads the catalog files. */
export async function readPinnedRevision(
  store: RunStore,
  meta: Pick<RunMeta, "run_id" | "catalog_revision" | "ownerScope">,
): Promise<{ revision: PipelineRevision; sources: RevisionSources } | undefined> {
  if (meta.catalog_revision === undefined) return undefined;
  const found = await runEffect(
    Effect.tryPromise({
      try: () =>
        store.revisions.getPipelineRevision(ownerScope(meta.ownerScope), meta.catalog_revision!),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    }),
  );
  if (!found) throw new RunRevisionMissingError(meta.run_id, meta.catalog_revision);
  return found;
}