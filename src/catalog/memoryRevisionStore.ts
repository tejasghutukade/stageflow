import type { OwnerScope } from "../owner/ownerScope.js";
import type { PipelineRevision, RevisionSources } from "./revision.js";
import type { RevisionStore } from "./revisionStore.js";

/** In-memory `RevisionStore`, keyed by owner and hash. For tests and `MemoryRunStore`. */
export class MemoryRevisionStore implements RevisionStore {
  private readonly rows = new Map<string, { revision: PipelineRevision; sources: RevisionSources }>();

  async putPipelineRevision(owner: OwnerScope, revision: PipelineRevision, sources: RevisionSources): Promise<void> {
    const key = `${owner.id}\0${revision.hash}`;
    if (this.rows.has(key)) return;
    this.rows.set(key, structuredClone({ revision, sources }));
  }

  async getPipelineRevision(
    owner: OwnerScope,
    hash: string,
  ): Promise<{ revision: PipelineRevision; sources: RevisionSources } | undefined> {
    const row = this.rows.get(`${owner.id}\0${hash}`);
    return row ? structuredClone(row) : undefined;
  }
}
