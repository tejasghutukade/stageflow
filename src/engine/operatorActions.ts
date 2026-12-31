import type { OwnerScope } from "../owner/ownerScope.js";
import type { OperatorActor } from "../types/operatorActor.js";
import {
  feedbackLoopId,
  foldRunState,
  isTimeoutFailure,
  type FoldedInstance,
  type FoldedRun,
} from "./decide.js";
import { engineAwait } from "./engineAwait.js";
import { EngineError } from "./errors.js";
import { RunEventStoreError, type RunEventStore } from "./eventStore.js";
import type { RunEvent, StoredRunEvent } from "./events.js";

type ActionInput = {
  store: RunEventStore;
  owner: OwnerScope;
  runId: string;
  stageInstanceId: string;
  at: string;
  actor?: OperatorActor;
};

function by(actor: OperatorActor | undefined): { actor?: OperatorActor } {
  return actor === undefined ? {} : { actor };
}

/**
 * Appends one operator action. Does not start the engine again.
 * Retries once when the append loses a race, after checking eligibility again.
 * When the run has finished failed, the append starts with `RunReopened`.
 */
async function appendAction(input: ActionInput, build: (events: readonly StoredRunEvent[]) => RunEvent[]): Promise<void> {
  const once = async (): Promise<void> => {
    const events = await engineAwait(() => input.store.read(input.owner, input.runId));
    const batch = build(events);
    const last = events.length === 0 ? 0 : events[events.length - 1]!.seq;
    await engineAwait(() =>
      input.store.append(
        input.owner,
        input.runId,
        last,
        batch.map((event) => ({ at: input.at, event })),
      ),
    );
  };

  try {
    await once();
  } catch (error) {
    if (error instanceof RunEventStoreError && error.code === "EVENT_SEQ_CONFLICT") {
      await once();
      return;
    }
    throw error;
  }
}

function rejectSealed(runId: string, finished: FoldedRun["finished"]): void {
  if (finished === "succeeded" || finished === "cancelled") {
    throw new EngineError("ENGINE_RUN_FINISHED", [runId]);
  }
}

function opened(events: readonly StoredRunEvent[], input: ActionInput): {
  folded: FoldedRun;
  inst: FoldedInstance | undefined;
} {
  const folded = foldRunState(events);
  rejectSealed(input.runId, folded.finished);
  return { folded, inst: folded.instances.get(input.stageInstanceId) };
}

function withReopen(
  finished: FoldedRun["finished"],
  reason: "retry" | "recover" | "resume",
  action: RunEvent,
  actor: OperatorActor | undefined,
): RunEvent[] {
  if (finished !== "failed") return [action];
  return [{ type: "RunReopened", reason, ...by(actor) }, action];
}

/** Fresh attempt of a failed stage. Downstream skipped because of that failure go back to pending. */
export async function retryStage(input: ActionInput): Promise<void> {
  await appendAction(input, (events) => {
    const { folded, inst } = opened(events, input);
    if (!retryable(inst)) throw new EngineError("ENGINE_STAGE_NOT_RETRYABLE", [input.stageInstanceId]);
    return withReopen(folded.finished, "retry", {
      type: "RetryRequested",
      stageInstanceId: input.stageInstanceId,
      requestedBy: "operator",
      ...by(input.actor),
    }, input.actor);
  });
}

export async function resumeStage(input: ActionInput): Promise<void> {
  await appendAction(input, (events) => {
    const { folded, inst } = opened(events, input);
    const timedOut = inst?.state === "failed" && isTimeoutFailure(inst.failure);
    const interrupted = inst?.state === "running";
    if (inst === undefined || (!timedOut && !interrupted)) {
      throw new EngineError("ENGINE_STAGE_NOT_RESUMABLE", [input.stageInstanceId]);
    }
    return withReopen(folded.finished, "resume", {
      type: "ResumeRequested",
      stageInstanceId: input.stageInstanceId,
      attempt: inst.attempt,
      ...by(input.actor),
    }, input.actor);
  });
}

/** Gives up on a running stage. Waiting stages are not abandonable. */
export async function abandonStage(input: ActionInput): Promise<void> {
  await appendAction(input, (events) => {
    const { inst } = opened(events, input);
    if (inst?.state !== "running") {
      throw new EngineError("ENGINE_STAGE_NOT_ABANDONABLE", [input.stageInstanceId]);
    }
    return [{ type: "StageAbandoned", stageInstanceId: input.stageInstanceId, ...by(input.actor) }];
  });
}

export async function decideRecovery(
  input: ActionInput & { action: "retry" | "stop"; guidance?: string },
): Promise<void> {
  await appendAction(input, (events) => {
    const { folded, inst } = opened(events, input);
    if (inst?.state !== "recovery_pending") {
      throw new EngineError("ENGINE_RECOVERY_NOT_PENDING", [input.stageInstanceId]);
    }
    return withReopen(folded.finished, "recover", {
      type: "RecoveryDecided",
      stageInstanceId: input.stageInstanceId,
      action: input.action,
      ...(input.guidance !== undefined ? { guidance: input.guidance } : {}),
      ...by(input.actor),
    }, input.actor);
  });
}

function retryable(inst: FoldedInstance | undefined): boolean {
  return inst?.state === "failed" && inst.recoveryStopped !== true;
}

/**
 * Decides a feedback loop parked by `wait_for_human`. `extend` accepts the deferred
 * send-back on the next `decide`; `continue` releases the stages after the source
 * (`FeedbackLoopDecided` plus `LoopContinued` by `operator`, in one append);
 * `abandon` fails the source. Does not start `runEngine` again.
 */
export async function decideFeedbackLoop(input: {
  store: RunEventStore;
  owner: OwnerScope;
  runId: string;
  sourceStageId: string;
  decision: "extend" | "continue" | "abandon";
  reason?: string;
  at: string;
  actor?: OperatorActor;
}): Promise<void> {
  const action: ActionInput = {
    store: input.store,
    owner: input.owner,
    runId: input.runId,
    stageInstanceId: input.sourceStageId,
    at: input.at,
  };
  await appendAction(action, (events) => {
    const { inst } = opened(events, action);
    if (inst?.state !== "feedback_pending") {
      throw new EngineError("ENGINE_FEEDBACK_NOT_PENDING", [input.sourceStageId]);
    }
    const loopId = feedbackLoopId(input.sourceStageId);
    const decided: RunEvent = {
      type: "FeedbackLoopDecided",
      sourceId: input.sourceStageId,
      loopId,
      decision: input.decision,
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
      ...by(input.actor),
    };
    if (input.decision !== "continue") return [decided];
    return [
      decided,
      {
        type: "LoopContinued",
        sourceId: input.sourceStageId,
        sourceAttempt: inst.attempt,
        loopId,
        by: "operator",
      },
    ];
  });
}
