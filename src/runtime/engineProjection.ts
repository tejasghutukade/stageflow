import { STAGE_ABANDONED_REASON, effectiveDag, foldRunState, type EnginePipeline } from "../engine/decide.js";
import type { RunEventStore } from "../engine/eventStore.js";
import type { NewRunEvent, RunEvent, StoredRunEvent } from "../engine/events.js";
import type { OwnerScope } from "../owner/ownerScope.js";
import { stageStatusFromEvents, type RunPipelineDagSnapshot, type RunStore } from "../runstore/port.js";
import type { StageEnvelope } from "../types/envelope.js";
import { feedbackRouteStageIds } from "./feedbackLoopRoute.js";
import { writeTerminalRunStatus } from "./pipelineScheduler.js";

/**
 * Copies engine events the stage runner does not write into the run and stage
 * tables the console, `get_run`, `sf runs` and the debug bundle already read.
 */
export async function projectEngineEvents(input: {
  store: RunStore;
  events: RunEventStore;
  owner: OwnerScope;
  runId: string;
  originalDag: RunPipelineDagSnapshot;
  batch: readonly NewRunEvent[];
}): Promise<void> {
  const { owner } = input;
  for (const item of input.batch) {
    await projectOne(input.store, owner, input.runId, input.originalDag, item.event);
  }
  if (input.batch.some((item) => item.event.type === "RunFinished" || item.event.type === "AttemptRejectedAfterSuccess")) {
    const stored = await input.events.read(input.owner, input.runId);
    await syncFoldedTerminal(input.store, owner, input.runId, stored);
  }
  if (input.batch.some((item) => item.event.type === "InstancesMinted")) {
    const stored = await input.events.read(input.owner, input.runId);
    const pipeline: EnginePipeline = { dag: input.originalDag };
    await input.store.updatePipelineDag(owner, input.runId, effectiveDag(pipeline, stored));
  }
}

async function appendStage(
  store: RunStore,
  owner: OwnerScope,
  runId: string,
  stageId: string,
  event: Parameters<RunStore["appendStageEvent"]>[3],
  fallbackAttempt?: number,
): Promise<void> {
  const latest = await store.getLatestStageExecution(owner, runId, stageId).catch(() => null);
  const attempt = latest?.attempt ?? fallbackAttempt;
  await store.appendStageEvent(owner, runId, stageId, event, attempt !== undefined ? { attempt } : undefined);
}

async function syncFoldedTerminal(
  store: RunStore,
  owner: OwnerScope,
  runId: string,
  stored: readonly StoredRunEvent[],
): Promise<void> {
  const folded = foldRunState(stored);
  for (const [stageId, inst] of folded.instances) {
    const events = await store.listStageEvents(owner, runId, stageId).catch(() => []);
    if (inst.state === "failed" && inst.failure !== undefined && stageStatusFromEvents(events) !== "failed") {
      await appendStage(store, owner, runId, stageId, { event: "failed", reason: inst.failure.reason });
    }
    if (inst.state === "skipped" && stageStatusFromEvents(events) !== "skipped") {
      await appendStage(store, owner, runId, stageId, { event: "skipped" });
    }
  }
}

async function projectOne(
  store: RunStore,
  owner: OwnerScope,
  runId: string,
  dag: RunPipelineDagSnapshot,
  event: RunEvent,
): Promise<void> {
  switch (event.type) {
    case "StageSkipped": {
      if (await hasStageEvent(store, owner, runId, event.stageInstanceId, "skipped")) return;
      await appendStage(store, owner, runId, event.stageInstanceId, { event: "skipped" });
      return;
    }
    case "StageAbandoned": {
      if (await hasStageEvent(store, owner, runId, event.stageInstanceId, "failed")) return;
      await appendStage(store, owner, runId, event.stageInstanceId, {
        event: "failed",
        reason: STAGE_ABANDONED_REASON,
        ...(event.actor ? { actor: event.actor } : {}),
      });
      return;
    }
    case "AttemptRejectedAfterSuccess": {
      await appendStage(store, owner, runId, event.stageInstanceId, {
        event: "failed",
        reason: event.reason,
      }, event.attempt);
      return;
    }
    case "SchedulingHalted": {
      await appendStage(store, owner, runId, event.stageInstanceId, {
        event: "message",
        role: "host",
        text: event.reason,
      });
      return;
    }
    case "RunCancelled": {
      await store.updateRunStatus(owner, runId, "cancelled");
      if (event.reason !== undefined && event.reason.trim() !== "") {
        await store.setCancelReason(owner, runId, event.reason);
      }
      return;
    }
    case "RunFinished": {
      if (event.status === "cancelled") {
        await store.updateRunStatus(owner, runId, "cancelled");
        return;
      }
      await writeTerminalRunStatus(store, owner, runId, event.status);
      return;
    }
    case "LoopSendBackAccepted":
      await projectSendBack(store, owner, runId, dag, event);
      return;
    case "FeedbackLoopParked":
      await projectParked(store, owner, runId, dag, event);
      return;
    case "FeedbackLoopDecided":
      await projectFeedbackDecision(store, owner, runId, event);
      return;
    case "LoopContinued":
      await store.updateFeedbackLoop(owner, runId, event.loopId, { state: "completed" }).catch(() => false);
      return;
    default:
      return;
  }
}

async function hasStageEvent(
  store: RunStore,
  owner: OwnerScope,
  runId: string,
  stageId: string,
  name: "skipped" | "failed",
): Promise<boolean> {
  const events = await store.listStageEvents(owner, runId, stageId).catch(() => []);
  return events.some((event) => event.event === name);
}

async function projectSendBack(
  store: RunStore,
  owner: OwnerScope,
  runId: string,
  dag: RunPipelineDagSnapshot,
  event: Extract<RunEvent, { type: "LoopSendBackAccepted" }>,
): Promise<void> {
  const loop = await ensureLoop(store, owner, runId, dag, event.sourceId, event.sourceAttempt, event.loopId);
  if (loop === undefined) return;
  const existing = await store.listFeedbackReplays(owner, runId, loop.loop_id);
  if (existing.some((replay) => replay.replay_number === event.replayNumber)) return;
  const envelope = await readEnvelope(store, owner, runId, event.sourceId);
  if (envelope === undefined) return;
  const route = routeIds(dag, event.sourceId, event.targetId);
  await store.createFeedbackReplay(owner, runId, {
    replay_id: event.replayId,
    loop_id: loop.loop_id,
    source_stage_id: event.sourceId,
    source_attempt: event.sourceAttempt,
    target_stage_id: event.targetId,
    replay_number: event.replayNumber,
    max_replays: loop.policy.max_replays,
    replay_session: loop.policy.replay_session,
    route_stage_ids: route,
    feedback_envelope: envelope,
    status: "active",
  });
  await store.updateFeedbackLoop(owner, runId, loop.loop_id, {
    state: "active",
    current_replay_id: event.replayId,
    current_replay_number: event.replayNumber,
  });
}

async function projectParked(
  store: RunStore,
  owner: OwnerScope,
  runId: string,
  dag: RunPipelineDagSnapshot,
  event: Extract<RunEvent, { type: "FeedbackLoopParked" }>,
): Promise<void> {
  await ensureLoop(store, owner, runId, dag, event.sourceId, event.sourceAttempt, event.loopId);
  await store.updateFeedbackLoop(owner, runId, event.loopId, { state: "waiting_for_human" }).catch(() => false);
  const latest = await store.getLatestStageExecution(owner, runId, event.sourceId).catch(() => null);
  const attempt = latest?.attempt ?? event.sourceAttempt;
  const events = await store.listStageEvents(owner, runId, event.sourceId, attempt).catch(() => []);
  if (stageStatusFromEvents(events) !== "waiting_for_input") {
    await appendStage(store, owner, runId, event.sourceId, { event: "waiting_for_input" }, event.sourceAttempt);
  }
}

async function projectFeedbackDecision(
  store: RunStore,
  owner: OwnerScope,
  runId: string,
  event: Extract<RunEvent, { type: "FeedbackLoopDecided" }>,
): Promise<void> {
  if (event.decision === "abandon") {
    await store.updateFeedbackLoop(owner, runId, event.loopId, { state: "abandoned" }).catch(() => false);
    await appendStage(store, owner, runId, event.sourceId, {
      event: "failed",
      reason: event.reason?.trim() || "feedback loop abandoned after max_replays",
      ...(event.actor ? { actor: event.actor } : {}),
    });
    return;
  }
  await store.updateFeedbackLoop(owner, runId, event.loopId, {
    state: event.decision === "continue" ? "completed" : "active",
  }).catch(() => false);
  await appendStage(store, owner, runId, event.sourceId, { event: "succeeded" });
}

async function ensureLoop(
  store: RunStore,
  owner: OwnerScope,
  runId: string,
  dag: RunPipelineDagSnapshot,
  sourceId: string,
  sourceAttempt: number,
  loopId: string,
) {
  const loops = await store.listFeedbackLoops(owner, runId).catch(() => []);
  const found = loops.find((loop) => loop.loop_id === loopId);
  if (found !== undefined) return found;
  const node = dag.nodes.find((item) => item.id === sourceId);
  if (node?.feedback_loop === undefined) return undefined;
  return store.createFeedbackLoop(owner, runId, {
    loop_id: loopId,
    source_stage_id: sourceId,
    source_attempt: sourceAttempt,
    policy: node.feedback_loop,
    state: "active",
  });
}

function routeIds(dag: RunPipelineDagSnapshot, sourceId: string, targetId: string): string[] {
  const source = dag.nodes.find((node) => node.id === sourceId);
  if (source === undefined) return [targetId, sourceId];
  try {
    return feedbackRouteStageIds(source, targetId);
  } catch {
    return [targetId, sourceId];
  }
}

async function readEnvelope(
  store: RunStore,
  owner: OwnerScope,
  runId: string,
  stageId: string,
): Promise<StageEnvelope | undefined> {
  try {
    return await store.readEnvelope(owner, runId, stageId);
  } catch {
    return undefined;
  }
}

export function projectingEventStore(
  inner: RunEventStore,
  project: (owner: OwnerScope, runId: string, events: NewRunEvent[]) => Promise<void>,
): RunEventStore {
  return {
    append: async (owner, runId, expectedLastSeq, events) => {
      const result = await inner.append(owner, runId, expectedLastSeq, events);
      await project(owner, runId, events);
      return result;
    },
    read: (owner, runId, options) => inner.read(owner, runId, options),
    lastSeq: (owner, runId) => inner.lastSeq(owner, runId),
  };
}
