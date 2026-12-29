import type { CatalogPath } from "../config/catalogSource.js";
import type { OwnerScope } from "../owner/ownerScope.js";
import type { PipelineRevision, RevisionSources } from "./revision.js";

/**
 * What a channel points into: one pipeline entry file of one project, or one project agent.
 * `projectKey` keeps two projects with the same pipeline path from sharing a channel.
 */
export type ChannelTarget =
  | { kind: "pipeline"; projectKey: string; entry: CatalogPath }
  | { kind: "agent"; projectKey: string; agentId: string };

/** A pipeline revision hash, or an agent revision number. */
export type ChannelRevision = string | number;

export type ChannelRecord = {
  channel: string;
  revision: ChannelRevision;
  updated_at: string;
};

/** The channel every target follows by default; it is never stored and can't be set. */
export const LATEST_CHANNEL = "latest";

const CHANNEL_NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export type CatalogChannelErrorCode =
  | "channel.reserved"
  | "channel.invalid_name"
  | "revision.not_found"
  | "revision.storage_failed";

export class CatalogChannelError extends Error {
  constructor(
    readonly code: CatalogChannelErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "CatalogChannelError";
  }
}

/** What a RevisionStore throws when its storage fails. It takes no cause: a driver error can carry SQL, hashes or source text. */
export function revisionStorageFailed(): CatalogChannelError {
  return new CatalogChannelError("revision.storage_failed", "The revision store could not read or write its storage");
}

const SAFE_ERROR_ID = /^[A-Za-z0-9_.-]{1,64}$/;

/** Logs which kind of failure hid behind `revision.storage_failed`: the driver's code or the error's name, never its message. */
export function logRevisionStorageFailure(error: unknown): void {
  const { code, name } = (error ?? {}) as { code?: unknown; name?: unknown };
  const id = [code, name].find((value) => typeof value === "string" && SAFE_ERROR_ID.test(value)) ?? "unknown error";
  console.error(`revision store: storage failed (${String(id)})`);
}

/** Throws a CatalogChannelError when `channel` can't be set. */
export function assertSettableChannel(channel: string): void {
  if (channel === LATEST_CHANNEL) {
    throw new CatalogChannelError("channel.reserved", `Channel "${LATEST_CHANNEL}" is reserved and can't be set`);
  }
  if (!CHANNEL_NAME.test(channel)) {
    throw new CatalogChannelError(
      "channel.invalid_name",
      `Invalid channel name "${channel}": use lowercase letters, digits, ".", "_" or "-" (at most 64 characters)`,
    );
  }
}

export function channelTargetKey(target: ChannelTarget): string {
  return `${target.projectKey}\u0000${target.kind === "pipeline" ? target.entry : target.agentId}`;
}

export function describeChannelTarget(target: ChannelTarget): string {
  return target.kind === "pipeline" ? `pipeline ${target.entry}` : `agent ${target.agentId}`;
}

/** Byte order of channel names, the order `listChannels` returns. */
export function compareChannelNames(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Every method may throw CatalogChannelError `revision.storage_failed` when the storage fails or holds
 * a row it can't read. Its message and properties carry no SQL, values, hashes or source text; a store never lets a
 * raw driver error through. `revisionStorageFailed()` builds it.
 */
export interface RevisionStore {
  /** Idempotent: a second put with the same hash is a no-op and keeps the first stored body. */
  putPipelineRevision(owner: OwnerScope, revision: PipelineRevision, sources: RevisionSources): Promise<void>;
  getPipelineRevision(
    owner: OwnerScope,
    hash: string,
  ): Promise<{ revision: PipelineRevision; sources: RevisionSources } | undefined>;
  /**
   * Point a channel at a stored revision. Throws CatalogChannelError: `channel.reserved` for `latest`,
   * `channel.invalid_name`, and `revision.not_found` when the revision isn't stored for the target.
   */
  setChannel(owner: OwnerScope, target: ChannelTarget, channel: string, revision: ChannelRevision): Promise<ChannelRecord>;
  getChannel(owner: OwnerScope, target: ChannelTarget, channel: string): Promise<ChannelRecord | undefined>;
  /** Stored channels, sorted by name in byte order (not by locale). `latest` is not listed. */
  listChannels(owner: OwnerScope, target: ChannelTarget): Promise<ChannelRecord[]>;
}
