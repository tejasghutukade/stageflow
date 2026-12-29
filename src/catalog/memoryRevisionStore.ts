import type { OwnerScope } from "../owner/ownerScope.js";
import type { PipelineRevision, RevisionSources } from "./revision.js";
import {
  assertSettableChannel,
  CatalogChannelError,
  channelTargetKey,
  compareChannelNames,
  describeChannelTarget,
  logRevisionStorageFailure,
  revisionStorageFailed,
  type ChannelRecord,
  type ChannelRevision,
  type ChannelTarget,
  type RevisionStore,
} from "./revisionStore.js";

/** Answers whether an agent revision is stored; the memory store holds no agents itself. */
export type AgentRevisionLookup = (
  owner: OwnerScope,
  projectKey: string,
  agentId: string,
  revision: number,
) => Promise<boolean>;

/** In-memory RevisionStore for tests and embedders without a SQLite store. */
export class MemoryRevisionStore implements RevisionStore {
  private readonly revisions = new Map<string, { revision: PipelineRevision; sources: RevisionSources }>();
  private readonly channels = new Map<string, Map<string, ChannelRecord>>();

  constructor(private readonly agentRevisionExists: AgentRevisionLookup = async () => false) {}

  async putPipelineRevision(owner: OwnerScope, revision: PipelineRevision, sources: RevisionSources): Promise<void> {
    const key = `${owner.id}\u0000${revision.hash}`;
    if (this.revisions.has(key)) return;
    this.revisions.set(key, structuredClone({ revision, sources }));
  }

  async getPipelineRevision(
    owner: OwnerScope,
    hash: string,
  ): Promise<{ revision: PipelineRevision; sources: RevisionSources } | undefined> {
    const found = this.revisions.get(`${owner.id}\u0000${hash}`);
    return found ? structuredClone(found) : undefined;
  }

  private async revisionExists(owner: OwnerScope, target: ChannelTarget, revision: ChannelRevision): Promise<boolean> {
    if (target.kind === "pipeline") {
      if (typeof revision !== "string") return false;
      const found = this.revisions.get(`${owner.id}\u0000${revision}`);
      return found !== undefined && found.revision.key.entry === target.entry;
    }
    if (typeof revision !== "number" || !Number.isInteger(revision)) return false;
    try {
      return await this.agentRevisionExists(owner, target.projectKey, target.agentId, revision);
    } catch (error) {
      logRevisionStorageFailure(error);
      throw revisionStorageFailed();
    }
  }

  private channelMap(owner: OwnerScope, target: ChannelTarget): Map<string, ChannelRecord> {
    const key = `${owner.id}\u0000${target.kind}\u0000${channelTargetKey(target)}`;
    let map = this.channels.get(key);
    if (!map) {
      map = new Map();
      this.channels.set(key, map);
    }
    return map;
  }

  async setChannel(
    owner: OwnerScope,
    target: ChannelTarget,
    channel: string,
    revision: ChannelRevision,
  ): Promise<ChannelRecord> {
    assertSettableChannel(channel);
    if (!(await this.revisionExists(owner, target, revision))) {
      throw new CatalogChannelError(
        "revision.not_found",
        `Revision ${String(revision)} is not stored for ${describeChannelTarget(target)}`,
      );
    }
    const record: ChannelRecord = { channel, revision, updated_at: new Date().toISOString() };
    this.channelMap(owner, target).set(channel, record);
    return { ...record };
  }

  async getChannel(owner: OwnerScope, target: ChannelTarget, channel: string): Promise<ChannelRecord | undefined> {
    const found = this.channelMap(owner, target).get(channel);
    return found ? { ...found } : undefined;
  }

  async listChannels(owner: OwnerScope, target: ChannelTarget): Promise<ChannelRecord[]> {
    return [...this.channelMap(owner, target).values()]
      .sort((a, b) => compareChannelNames(a.channel, b.channel))
      .map((record) => ({ ...record }));
  }
}
