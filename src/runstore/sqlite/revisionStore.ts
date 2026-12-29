import type Database from "better-sqlite3";
import type { PipelineRevision, RevisionSources } from "../../catalog/revision.js";
import {
  assertSettableChannel,
  CatalogChannelError,
  channelTargetKey,
  describeChannelTarget,
  logRevisionStorageFailure,
  revisionStorageFailed,
  type ChannelRecord,
  type ChannelRevision,
  type ChannelTarget,
  type RevisionStore,
} from "../../catalog/revisionStore.js";
import type { OwnerScope } from "../../owner/ownerScope.js";

type Row = { revision_json: string; sources_json: string };
type ChannelRow = { channel: string; revision: string; updated_at: string };

function toRecord(target: ChannelTarget, row: ChannelRow): ChannelRecord {
  return {
    channel: row.channel,
    revision: target.kind === "agent" ? Number(row.revision) : row.revision,
    updated_at: row.updated_at,
  };
}

/** Runs one storage step; anything but a CatalogChannelError is logged by code and becomes `revision.storage_failed`. */
function guarded<T>(step: () => T): T {
  try {
    return step();
  } catch (error) {
    if (error instanceof CatalogChannelError) throw error;
    logRevisionStorageFailure(error);
    throw revisionStorageFailed();
  }
}

export class SqliteRevisionStore implements RevisionStore {
  constructor(private readonly db: Database.Database) {}

  async putPipelineRevision(
    owner: OwnerScope,
    revision: PipelineRevision,
    sources: RevisionSources,
  ): Promise<void> {
    return guarded(() => {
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
    });
  }

  async getPipelineRevision(
    owner: OwnerScope,
    hash: string,
  ): Promise<{ revision: PipelineRevision; sources: RevisionSources } | undefined> {
    return guarded(() => {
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
    });
  }

  private revisionExists(owner: OwnerScope, target: ChannelTarget, revision: ChannelRevision): boolean {
    if (target.kind === "pipeline") {
      if (typeof revision !== "string") return false;
      const row = this.db
        .prepare(
          `SELECT revision_json FROM catalog_revisions
           WHERE owner_scope = ? AND hash = ? AND kind = 'pipeline'`,
        )
        .get(owner.id, revision) as { revision_json: string } | undefined;
      if (!row) return false;
      return (JSON.parse(row.revision_json) as PipelineRevision).key.entry === target.entry;
    }
    if (typeof revision !== "number" || !Number.isInteger(revision)) return false;
    const row = this.db
      .prepare(
        `SELECT 1 FROM agent_revisions
         WHERE owner_scope = ? AND project_key = ? AND agent_id = ? AND revision = ?`,
      )
      .get(owner.id, target.projectKey, target.agentId, revision);
    return row !== undefined;
  }

  async setChannel(
    owner: OwnerScope,
    target: ChannelTarget,
    channel: string,
    revision: ChannelRevision,
  ): Promise<ChannelRecord> {
    return guarded(() => {
      assertSettableChannel(channel);
      if (!this.revisionExists(owner, target, revision)) {
        throw new CatalogChannelError(
          "revision.not_found",
          `Revision ${String(revision)} is not stored for ${describeChannelTarget(target)}`,
        );
      }
      const row: ChannelRow = { channel, revision: String(revision), updated_at: new Date().toISOString() };
      this.db
        .prepare(
          `INSERT INTO catalog_channels (owner_scope, target_kind, target_key, channel, revision, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(owner_scope, target_kind, target_key, channel)
           DO UPDATE SET revision = excluded.revision, updated_at = excluded.updated_at`,
        )
        .run(owner.id, target.kind, channelTargetKey(target), channel, row.revision, row.updated_at);
      return toRecord(target, row);
    });
  }

  async getChannel(owner: OwnerScope, target: ChannelTarget, channel: string): Promise<ChannelRecord | undefined> {
    return guarded(() => {
      const row = this.db
        .prepare(
          `SELECT channel, revision, updated_at FROM catalog_channels
           WHERE owner_scope = ? AND target_kind = ? AND target_key = ? AND channel = ?`,
        )
        .get(owner.id, target.kind, channelTargetKey(target), channel) as ChannelRow | undefined;
      return row ? toRecord(target, row) : undefined;
    });
  }

  async listChannels(owner: OwnerScope, target: ChannelTarget): Promise<ChannelRecord[]> {
    return guarded(() => {
      const rows = this.db
        .prepare(
          `SELECT channel, revision, updated_at FROM catalog_channels
           WHERE owner_scope = ? AND target_kind = ? AND target_key = ?
           ORDER BY channel`,
        )
        .all(owner.id, target.kind, channelTargetKey(target)) as ChannelRow[];
      return rows.map((row) => toRecord(target, row));
    });
  }
}
