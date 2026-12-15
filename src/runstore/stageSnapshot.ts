import type { StageEnvelope } from "../types/envelope.js";
import { addModelUsage, emptyStageUsage, type StageUsage } from "../types/usage.js";
import { derivePendingPrompt } from "../hitl/qaTrail.js";
import type { RunStore, StageExecution, StageLogEvent, StageSnapshot } from "./port.js";
import { stageStatusFromEvents } from "./port.js";
import { listArtifactNames } from "./workspaceLayout.js";
import type { OwnerScope } from "../owner/ownerScope.js";

/**
 * The rows one stage's snapshot is built from. A `RunStore` reads them however
 * it stores them and passes them to `projectStageSnapshot`.
 */
export type StageSnapshotRows = {
  stageId: string;
  /** Every execution row of the stage (one per attempt), any order; empty when the stage has none. */
  executions: StageExecution[];
  /** Events of the latest attempt, oldest first; every event of the stage when it has no execution row. */
  events: StageLogEvent[];
  /** The latest attempt's envelope, or the stage's when it has no execution row; null when there is none. */
  envelope: StageEnvelope | null;
  /** Artifact paths of the latest attempt (attempt 1 when none), as `listArtifactNames` returns them. */
  artifacts: string[];
};

/** Latest execution row by attempt number, or null. */
export function latestStageExecution(executions: StageExecution[]): StageExecution | null {
  let latest: StageExecution | null = null;
  for (const e of executions) {
    if (latest === null || e.attempt > latest.attempt) latest = e;
  }
  return latest;
}

/** Build a stage snapshot from its rows. Pure: the same rows give the same snapshot. */
export function projectStageSnapshot(rows: StageSnapshotRows): StageSnapshot {
  const { stageId, executions, events, envelope, artifacts } = rows;
  const status = stageStatusFromEvents(events);
  const hasExecutions = executions.length > 0;
  const cost_usd = hasExecutions ? sumStageExecutionCost(executions) : undefined;
  const usage = hasExecutions ? mergeStageExecutionUsage(executions) : undefined;
  const last_at = events.length > 0 ? events[events.length - 1]?.at : undefined;
  const closed = status === "failed" || status === "succeeded" || status === "skipped";
  const pending = closed ? null : derivePendingPrompt(events);
  return {
    stage_id: stageId,
    status,
    events,
    envelope,
    artifacts,
    last_at,
    attempt_count: hasExecutions ? executions.length : 1,
    ...(pending ? { pending_prompt: pending } : {}),
    ...(cost_usd !== undefined ? { cost_usd } : {}),
    ...(usage !== undefined ? { usage } : {}),
  };
}

async function tryReadEnvelope(
  store: RunStore,
  owner: OwnerScope,
  runId: string,
  stageId: string,
  latest: StageExecution | null,
): Promise<StageEnvelope | null> {
  if (latest?.envelope != null) {
    return latest.envelope;
  }
  try {
    return await store.readEnvelope(owner, runId, stageId);
  } catch {
    return null;
  }
}

export type BuildStageSnapshotOptions = {
  /** Lists the latest attempt's artifacts. Default: read them from `workspaceDir` on local disk. */
  listArtifacts?: (stageId: string, attempt: number) => Promise<string[]>;
};

/**
 * Build a stage snapshot through `RunStore` reads. A store whose rows are
 * cheaper to read in bulk can call `projectStageSnapshot` directly instead.
 */
export async function buildStageSnapshotFromStore(
  store: RunStore,
  owner: OwnerScope,
  runId: string,
  stageId: string,
  workspaceDir: string,
  options: BuildStageSnapshotOptions = {},
): Promise<StageSnapshot> {
  const executions = await store.listStageExecutions(owner, runId, stageId);
  const latest = latestStageExecution(executions);
  const events = latest !== null
    ? await store.listStageEvents(owner, runId, stageId, latest.attempt)
    : await store.listStageEvents(owner, runId, stageId);
  const envelope = await tryReadEnvelope(store, owner, runId, stageId, latest);
  const attempt = latest?.attempt ?? 1;
  const artifacts = options.listArtifacts
    ? await options.listArtifacts(stageId, attempt)
    : await listArtifactNames(workspaceDir, stageId, attempt);
  return projectStageSnapshot({ stageId, executions, events, envelope, artifacts });
}

export function mergeStageExecutionUsage(
  executions: StageExecution[],
): StageUsage | undefined {
  const usages = executions
    .map((e) => e.usage)
    .filter((u): u is StageUsage => u !== undefined);
  if (usages.length === 0) return undefined;
  const merged = emptyStageUsage();
  for (const u of usages) {
    for (const [model, breakdown] of Object.entries(u.models)) {
      addModelUsage(merged, model, breakdown);
    }
  }
  merged.costUsd = usages.reduce((sum, u) => sum + u.costUsd, 0);
  return merged;
}

/** Sum cost across every attempt — retries are real spend too, so a stage's total isn't just its latest attempt. */
function sumStageExecutionCost(executions: StageExecution[]): number | undefined {
  const costs = executions.map((e) => e.cost_usd).filter((c): c is number => c !== undefined);
  if (costs.length === 0) return undefined;
  return costs.reduce((sum, c) => sum + c, 0);
}
