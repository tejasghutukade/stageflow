import type { OwnerScope } from "../owner/ownerScope.js";
import type { PipelineRevision, RevisionSources } from "./revision.js";

export interface RevisionStore {
  /** Idempotent: a second put with the same hash is a no-op and keeps the first stored body. */
  putPipelineRevision(owner: OwnerScope, revision: PipelineRevision, sources: RevisionSources): Promise<void>;
  getPipelineRevision(
    owner: OwnerScope,
    hash: string,
  ): Promise<{ revision: PipelineRevision; sources: RevisionSources } | undefined>;
}
