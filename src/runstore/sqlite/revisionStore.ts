import type Database from "better-sqlite3";
import type { PipelineRevision, RevisionSources } from "../../catalog/revision.js";
import type { RevisionStore } from "../../catalog/revisionStore.js";
import type { OwnerScope } from "../../owner/ownerScope.js";

type Row = { revision_json: string; sources_json: string };

export class SqliteRevisionStore implements RevisionStore {
  constructor(private readonly db: Database.Database) {}

  async putPipelineRevision(
    owner: OwnerScope,
    revision: PipelineRevision,
    sources: RevisionSources,
  ): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO catalog_revisions
           (owner_scope, hash, kind, pipeline_id, revision_json, sources_json, created_at)
         VALUES (?, ?, 'pipeline', ?, ?, ?, ?)
         ON CONFLICT(owner_scope, hash) DO NOTHING`,
      )
      .run(
        owner.id,
        revision.hash,
        revision.key.pipeline_id,
        JSON.stringify(revision),
        JSON.stringify(sources),
        new Date().toISOString(),
      );
  }

  async getPipelineRevision(
    owner: OwnerScope,
    hash: string,
  ): Promise<{ revision: PipelineRevision; sources: RevisionSources } | undefined> {
    const row = this.db
      .prepare(
        `SELECT revision_json, sources_json FROM catalog_revisions
         WHERE owner_scope = ? AND hash = ? AND kind = 'pipeline'`,
      )
      .get(owner.id, hash) as Row | undefined;
    if (!row) return undefined;
    return {
      revision: JSON.parse(row.revision_json) as PipelineRevision,
      sources: JSON.parse(row.sources_json) as RevisionSources,
    };
  }
}
