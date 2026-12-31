import path from "node:path";
import { agentHoldsManageTools } from "../agents/manageTools.js";
import type { AgentStorePort } from "../agents/storePort.js";
import { agentProjectKey } from "../agents/store.js";
import { isAgentError } from "../agents/errors.js";
import {
  CatalogChannelError,
  type ChannelRecord,
  type ChannelRevision,
  type ChannelTarget,
} from "../catalog/revisionStore.js";
import { callerMay } from "../owner/access.js";
import type { OwnerScope } from "../owner/ownerScope.js";
import type { RunStore } from "../runstore/port.js";
import { pinPipelineRevision, pipelineCatalogEntry, pipelineProjectKey } from "./pinCatalogRevision.js";

/** What to publish, as a caller names it: a pipeline file in a project, or a project agent. */
export type PublishTargetInput =
  | { kind: "pipeline"; projectRoot: string; pipelineFile: string }
  | { kind: "agent"; projectRoot: string; agentId: string };

export type ChannelFailureCode =
  | "channel.reserved"
  | "channel.invalid_name"
  | "revision.not_found"
  | "revision.storage_failed"
  | "pipeline.outside_project"
  | "pipeline.invalid"
  | "agent.not_found"
  | "agent.invalid"
  | "agent.sync_failed"
  | "insufficient_scope";

export type ChannelFailure = { ok: false; code: ChannelFailureCode; message: string; status: number };

export type PublishedChannel = {
  ok: true;
  target: ChannelTarget;
  channel: string;
  revision: ChannelRevision;
  updated_at: string;
  /** True when no revision was named and the current files were compiled and stored. */
  compiled: boolean;
};

export type ChannelListing = { ok: true; target: ChannelTarget; channels: ChannelRecord[] };

export type ChannelServiceDeps = {
  store: RunStore;
  /** Needed for agent targets; without it an agent target fails with agent.not_found. */
  agents?: AgentStorePort;
  /**
   * Brings an agent's stored revisions up to date with its file. Called before publishing an agent's current
   * revision, so a file edited since the Host last read it is what gets published.
   */
  syncAgent?: (projectRoot: string, agentId: string) => Promise<void>;
};

function failure(code: ChannelFailureCode, message: string): ChannelFailure {
  const status =
    code === "revision.not_found" || code === "agent.not_found"
      ? 404
      : code === "agent.invalid"
        ? 422
        : code === "agent.sync_failed" || code === "revision.storage_failed"
          ? 500
          : code === "insufficient_scope"
            ? 403
            : 400;
  return { ok: false, code, message, status };
}

function resolveTarget(input: PublishTargetInput): ChannelTarget | ChannelFailure {
  if (input.kind === "agent") {
    return { kind: "agent", projectKey: agentProjectKey(input.projectRoot), agentId: input.agentId };
  }
  const entry = pipelineCatalogEntry(input.projectRoot, path.resolve(input.projectRoot, input.pipelineFile));
  if (entry === undefined) {
    return failure("pipeline.outside_project", `Pipeline ${input.pipelineFile} is not inside the project root ${input.projectRoot}`);
  }
  return { kind: "pipeline", projectKey: pipelineProjectKey(input.projectRoot), entry };
}

/**
 * Point `channel` at a revision. With no revision, a pipeline's current files are compiled and
 * stored first, and an agent uses its current revision (the one a new session takes).
 */
export async function publishChannel(
  deps: ChannelServiceDeps,
  input: { owner: OwnerScope; target: PublishTargetInput; channel: string; revision?: ChannelRevision },
): Promise<PublishedChannel | ChannelFailure> {
  const target = resolveTarget(input.target);
  if ("ok" in target) return target;

  let revision = input.revision;
  let compiled = false;
  if (target.kind === "agent") {
    if (revision === undefined) {
      if (deps.syncAgent) {
        try {
          await deps.syncAgent(input.target.projectRoot, target.agentId);
        } catch (error) {
          if (!(isAgentError(error) && error.code === "agent.not_found")) {
            const detail = error instanceof Error ? error.message : String(error);
            return failure("agent.sync_failed", `Could not read agent ${target.agentId}'s file: ${detail}`);
          }
        }
      }
      const row = await deps.agents?.getDefinition(input.owner, target.projectKey, target.agentId);
      if (!row || row.currentRevision <= 0 || row.archived) {
        return failure("agent.not_found", `Agent ${target.agentId} has no stored revision in this project`);
      }
      // An invalid edit leaves the last valid revision current; publishing it would not be what the file says.
      if (row.issues.length > 0) {
        return failure(
          "agent.invalid",
          `Agent ${target.agentId}'s file has problems; fix it, or pass --revision to publish a stored revision`,
        );
      }
      revision = row.currentRevision;
    } else if (typeof revision === "string") {
      const parsed = /^\d+$/.test(revision) ? Number(revision) : Number.NaN;
      if (!Number.isSafeInteger(parsed)) {
        return failure("revision.not_found", `Agent revision must be a number, got "${revision}"`);
      }
      revision = parsed;
    }
  } else if (revision === undefined && input.target.kind === "pipeline") {
    const { projectRoot, pipelineFile } = input.target;
    try {
      const pinned = await pinPipelineRevision({
        store: deps.store,
        owner: input.owner,
        projectRoot,
        pipelineFile: path.resolve(projectRoot, pipelineFile),
      });
      if (pinned === undefined) {
        return failure("pipeline.outside_project", `Pipeline ${pipelineFile} is not inside the project root`);
      }
      revision = pinned.hash;
      compiled = true;
    } catch (error) {
      if (error instanceof CatalogChannelError) return failure(error.code, error.message);
      return failure("pipeline.invalid", error instanceof Error ? error.message : String(error));
    }
  } else if (revision !== undefined) {
    revision = String(revision);
  }
  if (revision === undefined) throw new Error("publishChannel: no revision resolved");

  // What a channel names runs with no person behind it, so only `manage` may point one at manage tools.
  if (target.kind === "agent" && !callerMay("manage")) {
    const found = await deps.agents?.getRevision(input.owner, target.projectKey, target.agentId, Number(revision));
    // Without a store to read the revision from, it cannot be shown to hold none.
    if (!deps.agents || (found && (await agentHoldsManageTools(deps.agents, input.owner, target.projectKey, found.definition)))) {
      return failure("insufficient_scope", "insufficient_scope: publishing an agent with tools that need the manage scope needs it");
    }
  }

  try {
    const record = await deps.store.revisions.setChannel(input.owner, target, input.channel, revision);
    return { ok: true, target, channel: record.channel, revision: record.revision, updated_at: record.updated_at, compiled };
  } catch (error) {
    if (error instanceof CatalogChannelError) return failure(error.code, error.message);
    throw error;
  }
}

/** Every stored channel of a target, sorted by name. */
export async function listTargetChannels(
  deps: ChannelServiceDeps,
  input: { owner: OwnerScope; target: PublishTargetInput },
): Promise<ChannelListing | ChannelFailure> {
  const target = resolveTarget(input.target);
  if ("ok" in target) return target;
  try {
    return { ok: true, target, channels: await deps.store.revisions.listChannels(input.owner, target) };
  } catch (error) {
    if (error instanceof CatalogChannelError) return failure(error.code, error.message);
    throw error;
  }
}
