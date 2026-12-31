import { Effect } from "effect";
import { runEffect } from "../effect/runEffect.js";
import { RunStoreService, runStoreFromInstance } from "../runstore/runStoreEffect.js";
import type {
  FeedbackLoopRecord,
  RunStore,
  StageSnapshot,
} from "../runstore/port.js";
import type { StageEnvelope } from "../types/envelope.js";
import type {
  ResolvedPipelineDag,
  ResolvedPipelineStageNode,
} from "../types/pipeline.js";
import {
  terminalizeCurrentFeedbackReplay,
  updateFeedbackReplaySourcePass,
} from "./feedbackLoopCoordinator.js";
import type { FeedbackScheduleState } from "./feedbackLoopSchedule.js";
import { createFeedbackScheduleState } from "./feedbackLoopSchedule.js";
import {
  applySendBack,
  releaseHold,
  type ReplayScheduleHandle,
} from "./replayLifecycle.js";
import type { OperatorActor } from "../types/operatorActor.js";
import type { OwnerScope } from "../owner/ownerScope.js";

export type FeedbackLoopDecisionKind = "extend" | "continue" | "abandon";

export type FeedbackLoopDecisionInput = {
  decision: FeedbackLoopDecisionKind;
  reason?: string;
};

type StageScheduleState =
  | "pending"
  | "active"
  | "waiting"
  | "succeeded"
  | "failed"
  | "skipped";

export type FeedbackLoopDecisionScheduleContext = {
  dag: ResolvedPipelineDag;
  sourceNode: ResolvedPipelineStageNode;
  states: Map<string, StageScheduleState>;
  completedEnvelopes: Map<string, StageEnvelope>;
  feedback: FeedbackScheduleState;
};

export type ResolveFeedbackLoopDecisionResult =
  | {
      ok: true;
      effect: "extended";
      loop: FeedbackLoopRecord;
      replayId: string;
    }
  | {
      ok: true;
      effect: "continued";
      loop: FeedbackLoopRecord;
    }
  | {
      ok: true;
      effect: "abandoned";
      loop: FeedbackLoopRecord;
      reason: string;
    }
  | { ok: false; reason: string };

const DECISION_CONFLICT =
  "feedback loop decision conflict: no longer waiting_for_human";

async function appendFeedbackLoopDecided(
  store: RunStore,
  owner: OwnerScope,
  runId: string,
  loop: FeedbackLoopRecord,
  decision: FeedbackLoopDecisionKind,
  reason?: string,
  actor?: OperatorActor,
): Promise<void> {
  const latest = await store.getLatestStageExecution(owner, runId, loop.source_stage_id);
  const attempt = latest?.attempt;
  const eventOptions = attempt !== undefined ? { attempt } : undefined;
  const trimmed = reason?.trim();
  await store.appendStageEvent(
    owner,
    runId,
    loop.source_stage_id,
    {
      event: "feedback_loop_decided",
      decision,
      loopId: loop.loop_id,
      ...(trimmed ? { reason: trimmed } : {}),
      ...(actor ? { actor } : {}),
    },
    eventOptions,
  );
}

async function clearSourceWaiting(
  store: RunStore,
  owner: OwnerScope,
  runId: string,
  sourceStageId: string,
  nextStatus: Extract<StageSnapshot["status"], "succeeded" | "failed">,
  reason?: string,
  actor?: OperatorActor,
): Promise<void> {
  const latest = await store.getLatestStageExecution(owner, runId, sourceStageId);
  const attempt = latest?.attempt;
  const eventOptions = attempt !== undefined ? { attempt } : undefined;
  if (nextStatus === "failed") {
    await store.appendStageEvent(
      owner,
      runId,
      sourceStageId,
      {
        event: "failed",
        reason: reason ?? "feedback loop abandoned after max_replays",
        ...(actor ? { actor } : {}),
      },
      eventOptions,
    );
  } else {
    await store.appendStageEvent(
      owner,
      runId,
      sourceStageId,
      { event: "succeeded" },
      eventOptions,
    );
  }
  if (latest !== null && latest !== undefined) {
    await store.updateStageExecution(owner, runId, sourceStageId, latest.attempt, {
      status: nextStatus,
      ...(nextStatus === "failed"
        ? { finished_at: new Date().toISOString() }
        : {}),
    });
  }
}

async function resolveSourceNode(
  store: RunStore,
  owner: OwnerScope,
  runId: string,
  sourceStageId: string,
  schedule?: FeedbackLoopDecisionScheduleContext,
): Promise<
  | { ok: true; dag: ResolvedPipelineDag; sourceNode: ResolvedPipelineStageNode }
  | { ok: false; reason: string }
> {
  if (schedule !== undefined) {
    return {
      ok: true,
      dag: schedule.dag,
      sourceNode: schedule.sourceNode,
    };
  }
  const meta = await store.readRunMeta(owner, runId);
  const dag = meta.pipeline_dag;
  if (dag === undefined || dag === null) {
    return {
      ok: false,
      reason: "cannot resolve feedback loop decision without pipeline_dag on run",
    };
  }
  const sourceNode = dag.nodes.find((n) => n.id === sourceStageId);
  if (sourceNode === undefined || sourceNode.feedback_loop === undefined) {
    return {
      ok: false,
      reason: `source stage "${sourceStageId}" missing feedback_loop policy`,
    };
  }
  return { ok: true, dag, sourceNode };
}

export async function resolveFeedbackLoopDecision(options: {
  store: RunStore;
  owner: OwnerScope;
  runId: string;
  decision: FeedbackLoopDecisionKind;
  loopId?: string;
  reason?: string;
  schedule?: FeedbackLoopDecisionScheduleContext;
  /** The operator who decided, recorded on the events the decision writes. */
  actor?: OperatorActor;
}): Promise<ResolveFeedbackLoopDecisionResult> {
  const { owner } = options;
  const { store, runId, decision, schedule } = options;
  const loops = await store.listFeedbackLoops(owner, runId);
  const loop =
    options.loopId !== undefined
      ? loops.find((entry) => entry.loop_id === options.loopId)
      : loops
          .filter((entry) => entry.state === "waiting_for_human")
          .sort((a, b) => b.updated_at.localeCompare(a.updated_at))[0];

  if (loop === undefined) {
    return {
      ok: false,
      reason:
        options.loopId !== undefined
          ? `feedback loop not found: ${options.loopId}`
          : "no feedback loop is waiting_for_human",
    };
  }
  if (loop.state !== "waiting_for_human") {
    return {
      ok: false,
      reason: `feedback loop "${loop.loop_id}" is not waiting_for_human (state=${loop.state})`,
    };
  }

  if (decision === "extend") {
    const deferred = loop.deferred_send_back;
    if (deferred === undefined) {
      return {
        ok: false,
        reason: `feedback loop "${loop.loop_id}" has no deferred send_back to extend`,
      };
    }
    const resolved = await resolveSourceNode(
      store,
      owner,
      runId,
      loop.source_stage_id,
      schedule,
    );
    if (!resolved.ok) return resolved;

    const bumpedPolicy = {
      ...loop.policy,
      max_replays: loop.policy.max_replays + 1,
    };
    const casOk = await store.updateFeedbackLoop(
      owner,
      runId,
      loop.loop_id,
      {
        policy: bumpedPolicy,
        state: "active",
      },
      { expectedState: "waiting_for_human" },
    );
    if (!casOk) {
      return {
        ok: false,
        reason: `${DECISION_CONFLICT} (loop=${loop.loop_id})`,
      };
    }
    await appendFeedbackLoopDecided(store, owner, runId, loop, "extend", options.reason, options.actor);
    await clearSourceWaiting(store, owner, runId, loop.source_stage_id, "succeeded", undefined, options.actor);

    if (schedule === undefined) {
      const applied = await applySendBack({
        owner,
        store,
        runId,
        sourceNode: resolved.sourceNode,
        sourceAttempt: deferred.source_attempt,
        envelope: deferred.feedback_envelope,
        schedule: { feedback: createFeedbackScheduleState() },
        projection: {
          dag: resolved.dag,
          states: new Map(),
          completedEnvelopes: new Map(),
        },
      });
      if (applied.kind === "rejected") {
        return { ok: false, reason: applied.reason };
      }
      if (applied.kind === "waiting_for_human") {
        return {
          ok: false,
          reason: "extend still exceeded max_replays after bump",
        };
      }
      const updated = await store.getFeedbackLoop(owner, runId, loop.loop_id);
      return {
        ok: true,
        effect: "extended",
        loop: updated,
        replayId: applied.replayId,
      };
    }

    const handle: ReplayScheduleHandle = { feedback: schedule.feedback };
    const applied = await applySendBack({
      owner,
      store,
      runId,
      sourceNode: resolved.sourceNode,
      sourceAttempt: deferred.source_attempt,
      envelope: deferred.feedback_envelope,
      schedule: handle,
      projection: {
        dag: schedule.dag,
        states: schedule.states,
        completedEnvelopes: schedule.completedEnvelopes,
      },
    });
    if (applied.kind === "rejected") {
      return { ok: false, reason: applied.reason };
    }
    if (applied.kind === "waiting_for_human") {
      return {
        ok: false,
        reason: "extend still exceeded max_replays after bump",
      };
    }

    const updated = await store.getFeedbackLoop(owner, runId, loop.loop_id);
    return {
      ok: true,
      effect: "extended",
      loop: updated,
      replayId: applied.replayId,
    };
  }

  if (decision === "continue") {
    const deferred = loop.deferred_send_back;
    const casOk = await store.updateFeedbackLoop(
      owner,
      runId,
      loop.loop_id,
      { state: "continued" },
      { expectedState: "waiting_for_human" },
    );
    if (!casOk) {
      return {
        ok: false,
        reason: `${DECISION_CONFLICT} (loop=${loop.loop_id})`,
      };
    }
    await appendFeedbackLoopDecided(store, owner, runId, loop, "continue", options.reason, options.actor);
    await terminalizeCurrentFeedbackReplay(store, owner, runId, loop, "completed");
    await clearSourceWaiting(store, owner, runId, loop.source_stage_id, "succeeded", undefined, options.actor);
    await updateFeedbackReplaySourcePass({
      owner,
      store,
      runId,
      loop,
      sourceStageId: loop.source_stage_id,
      status: "succeeded",
      ...(deferred !== undefined
        ? { envelope: deferred.feedback_envelope }
        : {}),
    });
    if (schedule !== undefined) {
      schedule.states.set(loop.source_stage_id, "succeeded");
      if (
        schedule.completedEnvelopes.get(loop.source_stage_id) === undefined &&
        deferred !== undefined
      ) {
        schedule.completedEnvelopes.set(
          loop.source_stage_id,
          deferred.feedback_envelope,
        );
      }
      releaseHold({ feedback: schedule.feedback });
    }
    const updated = await store.getFeedbackLoop(owner, runId, loop.loop_id);
    return { ok: true, effect: "continued", loop: updated };
  }

  const abandonReason =
    options.reason?.trim() ||
    `feedback loop abandoned after max_replays (${loop.policy.max_replays})`;
  const casOk = await store.updateFeedbackLoop(
    owner,
    runId,
    loop.loop_id,
    { state: "abandoned" },
    { expectedState: "waiting_for_human" },
  );
  if (!casOk) {
    return {
      ok: false,
      reason: `${DECISION_CONFLICT} (loop=${loop.loop_id})`,
    };
  }
  await appendFeedbackLoopDecided(store, owner, runId, loop, "abandon", abandonReason, options.actor);
  await terminalizeCurrentFeedbackReplay(store, owner, runId, loop, "failed");
  await clearSourceWaiting(store, owner, runId, loop.source_stage_id, "failed", abandonReason, options.actor);
  await updateFeedbackReplaySourcePass({
    owner,
    store,
    runId,
    loop,
    sourceStageId: loop.source_stage_id,
    status: "failed",
  });
  if (schedule !== undefined) {
    schedule.states.set(loop.source_stage_id, "failed");
    releaseHold({ feedback: schedule.feedback });
  }
  await runEffect(
    Effect.gen(function* () {
      const runStore = yield* RunStoreService;
      yield* runStore.updateRunStatus(owner, runId, "failed");
    }).pipe(Effect.provide(runStoreFromInstance(store))),
  );
  const updated = await store.getFeedbackLoop(owner, runId, loop.loop_id);
  return {
    ok: true,
    effect: "abandoned",
    loop: updated,
    reason: abandonReason,
  };
}
