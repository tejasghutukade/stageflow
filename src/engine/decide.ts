import { isStageTimeoutReason } from "../agent/stageTimeout.js";
import { predecessorEdges } from "../config/pipelineNeeds.js";
import {
  classifyInboundAfterSuccess,
  isEagerSingleParentIfSkip,
  joinAllowsRun,
  pickStalledJoinSkips,
  type StageScheduleState,
} from "../config/joinReadiness.js";
import {
  cloneFailFastSkipIds,
  cloneFailureContinuesSchedule,
  cloneScheduleAllowsRun,
  mint,
  skipRejectedNeedDependents,
  type MintResult,
} from "../runtime/cloneSchedule.js";
import { feedbackRouteStageIds, postSourceStageIds } from "../runtime/feedbackLoopRoute.js";
import { functionSelectionReleases } from "../runtime/functionRouteSelection.js";
import type { FeedbackLoopContext } from "../agent/port.js";
import type { RunPipelineDagSnapshot } from "../runstore/port.js";
import { appendCloneInstances } from "../runstore/pipelineDagSnapshot.js";
import { cloneInstanceOrdinal } from "../runstore/stageInstanceId.js";
import type { RecoveryPolicy } from "../types/completion.js";
import type { StageEnvelope } from "../types/envelope.js";
import type { StageGateKind } from "../types/stage.js";
import type { StoredRunEvent } from "./events.js";

/** The reason the current engine records when an operator abandons a running stage. */
export const STAGE_ABANDONED_REASON = "process_interrupted: operator abandoned stage";

export type SchedulingHaltCode = "ROUTE_IF_FIELD_MISSING" | "FUNCTION_ROUTE_FAILED";

export type FeedbackSessionMode = "feedback_resume" | "new_session";

export type AttemptCarry = {
  failedChecks?: unknown;
  guidance?: string;
  /** Set for a stage replayed by a feedback loop; kept by every later attempt of the replay. */
  feedback?: FeedbackLoopContext;
  sessionMode?: FeedbackSessionMode;
};

export type EnginePipeline = { dag: RunPipelineDagSnapshot };

export type GateRef = { gateId: string; kind: StageGateKind; prompt: unknown };

export type GateAnswer = { gateId: string; answer: unknown };

export type Command =
  | { type: "ScheduleStage"; stageInstanceId: string; attempt: number; carry?: AttemptCarry }
  | {
      type: "SkipStage";
      stageInstanceId: string;
      reason: "join_stalled" | "upstream_failed" | "route_not_taken" | "superseded" | "operator";
      causeStageInstanceId?: string;
    }
  | { type: "SelectRoute"; stageInstanceId: string; attempt: number }
  | { type: "HaltScheduling"; stageInstanceId: string; code: SchedulingHaltCode; reason: string }
  | {
      type: "ResumeAttempt";
      stageInstanceId: string;
      attempt: number;
      mode: "answers" | "continue";
      answers: GateAnswer[];
    }
  | {
      type: "AcceptSendBack";
      sourceId: string;
      sourceAttempt: number;
      targetId: string;
      loopId: string;
      replayId: string;
      replayNumber: number;
    }
  | {
      type: "RejectAfterSuccess";
      stageInstanceId: string;
      attempt: number;
      code: "FEEDBACK_MAX_REPLAYS" | "FEEDBACK_LOOP_ACTIVE" | "CLONE_MINT_FAILED";
      reason: string;
    }
  | { type: "ParkSendBack"; sourceId: string; sourceAttempt: number; loopId: string; targetId: string }
  | { type: "ContinueLoop"; sourceId: string; sourceAttempt: number; loopId: string }
  | {
      type: "MintInstances";
      emitterId: string;
      emitterAttempt: number;
      catalogChildId: string;
      instanceIds: string[];
    }
  | { type: "FinishRun"; status: "succeeded" | "failed" | "cancelled" };

/** One `InstancesMinted`: the clone instances of one successful emitter attempt. */
export type FoldedCohort = {
  emitterId: string;
  emitterAttempt: number;
  catalogChildId: string;
  instanceIds: string[];
  /** `<emitterId>:<emitterAttempt>`, the `active_fork_generation_id` a replayed Join carries. */
  generationId: string;
};

export function cloneGenerationId(emitterId: string, emitterAttempt: number): string {
  return `${emitterId}:${emitterAttempt}`;
}

type MintedEvent = Extract<StoredRunEvent["event"], { type: "InstancesMinted" }>;

function applyMinted(dag: RunPipelineDagSnapshot, event: MintedEvent): RunPipelineDagSnapshot {
  const startAt = cloneInstanceOrdinal(event.instanceIds[0] ?? "", event.catalogChildId);
  return appendCloneInstances(dag, {
    catalogId: event.catalogChildId,
    predecessorId: event.emitterId,
    count: event.instanceIds.length,
    ...(startAt !== undefined ? { startAt } : {}),
  }).snapshot;
}

/** The DAG the run is working on: `pipeline.dag` plus every `InstancesMinted`, in log order. */
export function effectiveDag(pipeline: EnginePipeline, events: readonly StoredRunEvent[]): RunPipelineDagSnapshot {
  let dag = pipeline.dag;
  for (const { event } of events) {
    if (event.type === "InstancesMinted") dag = applyMinted(dag, event);
  }
  return dag;
}

/** `loop:<sourceId>`. Deterministic, so `decide` can name the loop and its replays. */
export function feedbackLoopId(sourceId: string): string {
  return `loop:${sourceId}`;
}

export function feedbackReplayId(sourceId: string, replayNumber: number): string {
  return `${feedbackLoopId(sourceId)}:${replayNumber}`;
}

export function feedbackMaxReplaysReason(maxReplays: number): string {
  return `feedback loop exceeded max_replays (${maxReplays}); require_continue`;
}

export function feedbackLoopActiveReason(otherSourceId: string): string {
  return `run already has an active feedback loop from "${otherSourceId}"`;
}

export function feedbackAbandonReason(maxReplays: number): string {
  return `feedback loop abandoned after max_replays (${maxReplays})`;
}

export type InstanceState =
  | "pending"
  | "scheduled"
  | "running"
  | "waiting"
  | "recovery_pending"
  /** A send-back past `max_replays` with `wait_for_human`, until `FeedbackLoopDecided`. */
  | "feedback_pending"
  | "succeeded"
  | "failed"
  | "skipped";

export type ReplayCarry = { feedback: FeedbackLoopContext; sessionMode: FeedbackSessionMode };

export type FoldedInstance = {
  state: InstanceState;
  attempt: number;
  envelope?: StageEnvelope;
  /**
   * Gate answers for `mode: "answers"`, or a timeout resume for `mode: "continue"`.
   * Set when the attempt should be continued rather than started again.
   */
  resume?: { mode: "answers" | "continue"; answers: GateAnswer[] };
  failure?: { reason: string; code?: string };
  /** Evidence for the next attempt, from a verify failure or a recovery retry. */
  carry?: AttemptCarry;
  verify?: { reason: string; failedChecks?: unknown };
  /** `RecoveryDecided` stop: the stage stays failed for this run. */
  recoveryStopped?: boolean;
  /** Operator abandon. A later attempt outcome does not clear it. */
  abandoned?: boolean;
  /** Schedule even while another failure is halting the run. */
  forceSchedule?: boolean;
  /** Set while the stage is skipped because of this stage. */
  skipCause?: string;
  /** The function route's choice for this succeeded attempt. */
  routeSelected?: string[];
  /** Feedback context of the active replay. Every attempt of the stage in that replay carries it. */
  replayCarry?: ReplayCarry;
};

/** What the engine hands the executor for the next attempt of this instance. */
export function carryOf(inst: FoldedInstance | undefined): AttemptCarry | undefined {
  if (inst === undefined) return undefined;
  const merged: AttemptCarry = {
    ...inst.carry,
    ...(inst.replayCarry !== undefined
      ? { feedback: inst.replayCarry.feedback, sessionMode: inst.replayCarry.sessionMode }
      : {}),
  };
  return Object.keys(merged).length > 0 ? merged : undefined;
}

/** One feedback loop, from its source stage. */
export type FoldedLoop = {
  sourceId: string;
  loopId: string;
  /** Accepted send-backs. The next replay number is this plus one. */
  replays: number;
  /** `extend` decisions: each raises the effective `max_replays` by one. */
  extensions: number;
  /** A replay is in progress: the stages after the source are held. */
  active: boolean;
  /** Source attempts that have a `LoopSendBackAccepted`. */
  acceptedAttempts: Set<number>;
  /** Source attempts whose send-back an operator turned into a continue. */
  settledAttempts: Set<number>;
  /** Per stage, the attempt whose session a resumed replay continues. */
  origins: Map<string, number>;
  routeStageIds: string[];
  parked?: { sourceAttempt: number; targetId: string };
};

export function isTimeoutFailure(failure: { reason: string; code?: string } | undefined): boolean {
  if (failure === undefined) return false;
  return failure.code === "STAGE_TIMEOUT" || isStageTimeoutReason(failure.reason);
}

export type TrackedGate = GateRef & {
  stageInstanceId: string;
  attempt: number;
  answered: boolean;
  answer: unknown;
  order: number;
};

/**
 * The current gate window of each stage instance. A new `GateOpened` after every
 * gate in the window was answered starts the next window, which is what a later
 * `ask_operator` in the same attempt looks like. Terminal attempts have none.
 */
export function readGateWindows(events: readonly StoredRunEvent[]): Map<string, TrackedGate[]> {
  const windows = new Map<string, TrackedGate[]>();
  let order = 0;
  const fresh = (id: string): TrackedGate[] => {
    const slots: TrackedGate[] = [];
    windows.set(id, slots);
    return slots;
  };
  for (const { event } of events) {
    switch (event.type) {
      case "AttemptStarted":
      case "AttemptSucceeded":
      case "AttemptFailed":
      case "StageSkipped":
      case "VerifyFailed":
      case "StageAbandoned":
        fresh(event.stageInstanceId);
        break;
      case "GateOpened": {
        let slots = windows.get(event.stageInstanceId) ?? fresh(event.stageInstanceId);
        if (slots.length > 0 && slots.every((slot) => slot.answered)) slots = fresh(event.stageInstanceId);
        slots.push({
          stageInstanceId: event.stageInstanceId,
          attempt: event.attempt,
          gateId: event.gateId,
          kind: event.kind,
          prompt: event.prompt,
          answered: false,
          answer: undefined,
          order: order++,
        });
        break;
      }
      case "GateAnswered": {
        for (const slots of windows.values()) {
          const slot = slots.find((candidate) => candidate.gateId === event.gateId && !candidate.answered);
          if (slot === undefined) continue;
          slot.answered = true;
          slot.answer = event.answer;
          break;
        }
        break;
      }
      default:
        break;
    }
  }
  return windows;
}

export type FoldedRun = {
  instances: ReadonlyMap<string, FoldedInstance>;
  /** Clone cohorts in the order they were minted. */
  cohorts: readonly FoldedCohort[];
  loops: ReadonlyMap<string, FoldedLoop>;
  /** `SchedulingHalted`: no new scheduling for the rest of the run. */
  halt: { stageInstanceId: string; code: SchedulingHaltCode; reason: string } | undefined;
  cancelled: boolean;
  finished: "succeeded" | "failed" | "cancelled" | undefined;
};

function recoveryOf(
  dag: RunPipelineDagSnapshot | undefined,
  stageInstanceId: string,
): RecoveryPolicy | undefined {
  return dag?.nodes?.find((node) => node.id === stageInstanceId)?.recovery;
}

function checksCarry(include: boolean, failedChecks: unknown): AttemptCarry | undefined {
  if (!include) return undefined;
  return { failedChecks };
}

function reopenSkippedBecause(instances: Map<string, FoldedInstance>, root: string): void {
  for (const [id, inst] of [...instances]) {
    if (inst.state === "skipped" && inst.skipCause === root) {
      instances.set(id, {
        state: "pending",
        attempt: inst.attempt,
        ...(inst.replayCarry !== undefined ? { replayCarry: inst.replayCarry } : {}),
      });
    }
  }
}

function feedbackPolicyOf(dag: RunPipelineDagSnapshot | undefined, sourceId: string) {
  return dag?.nodes?.find((node) => node.id === sourceId)?.feedback_loop;
}

function scheduleStage(stageInstanceId: string, attempt: number, carry?: AttemptCarry): Command {
  return {
    type: "ScheduleStage",
    stageInstanceId,
    attempt,
    ...(carry !== undefined ? { carry } : {}),
  };
}

/** Every parent skipped for this same stage. Otherwise the join was skipped for another reason. */
function joinStallCause(pipeline: EnginePipeline, stageInstanceId: string, folded: FoldedRun): string | undefined {
  const node = pipeline.dag.nodes.find((candidate) => candidate.id === stageInstanceId);
  if (node === undefined) return undefined;
  const parents = predecessorEdges(node).map((edge) => edge.id);
  if (parents.length === 0) return undefined;
  const causes = parents.map((id) => folded.instances.get(id)?.skipCause);
  const first = causes[0];
  if (first === undefined || causes.some((cause) => cause !== first)) return undefined;
  return first;
}

/** Folds the log into per-instance state. Pure; never mutates `events`. */
export function foldRunState(events: readonly StoredRunEvent[]): FoldedRun {
  const instances = new Map<string, FoldedInstance>();
  const loops = new Map<string, FoldedLoop>();
  const cohorts: FoldedCohort[] = [];
  let dag: RunPipelineDagSnapshot | undefined;
  let cancelled = false;
  let halt: FoldedRun["halt"];
  let finished: FoldedRun["finished"];
  /** Every write keeps the replay carry, so a retry or repair inside a replay is still part of it. */
  const set = (id: string, next: FoldedInstance) => {
    const replayCarry = next.replayCarry ?? instances.get(id)?.replayCarry;
    instances.set(id, replayCarry !== undefined ? { ...next, replayCarry } : next);
  };
  const loopOf = (sourceId: string): FoldedLoop => {
    let loop = loops.get(sourceId);
    if (loop === undefined) {
      loop = {
        sourceId,
        loopId: feedbackLoopId(sourceId),
        replays: 0,
        extensions: 0,
        active: false,
        acceptedAttempts: new Set(),
        settledAttempts: new Set(),
        origins: new Map(),
        routeStageIds: [],
      };
      loops.set(sourceId, loop);
    }
    return loop;
  };
  const endReplay = (loop: FoldedLoop) => {
    loop.active = false;
    delete loop.parked;
    for (const id of loop.routeStageIds) {
      const inst = instances.get(id);
      if (inst?.replayCarry === undefined) continue;
      const { replayCarry: _dropped, ...rest } = inst;
      instances.set(id, rest);
    }
  };
  for (const { event } of events) {
    switch (event.type) {
      case "RunStarted":
        dag = event.dag;
        break;
      case "StageScheduled":
      case "AttemptStarted": {
        const previous = instances.get(event.stageInstanceId);
        const carry =
          previous?.carry !== undefined &&
          (event.attempt === previous.attempt || event.attempt === previous.attempt + 1)
            ? previous.carry
            : undefined;
        set(event.stageInstanceId, {
          state: event.type === "StageScheduled" ? "scheduled" : "running",
          attempt: event.attempt,
          ...(carry !== undefined ? { carry } : {}),
        });
        break;
      }
      case "AttemptSucceeded": {
        const current = instances.get(event.stageInstanceId);
        if (current?.abandoned) break;
        set(event.stageInstanceId, {
          state: "succeeded",
          attempt: event.attempt,
          envelope: event.envelope,
        });
        break;
      }
      case "AttemptFailed": {
        const current = instances.get(event.stageInstanceId);
        if (current?.abandoned) break;
        set(event.stageInstanceId, {
          state: "failed",
          attempt: event.attempt,
          failure: {
            reason: event.reason,
            ...(event.code !== undefined ? { code: event.code } : {}),
          },
        });
        break;
      }
      case "StageSkipped":
        set(event.stageInstanceId, {
          state: "skipped",
          attempt: instances.get(event.stageInstanceId)?.attempt ?? 0,
          ...(event.causeStageInstanceId !== undefined ? { skipCause: event.causeStageInstanceId } : {}),
        });
        break;
      case "VerifyFailed": {
        if (instances.get(event.stageInstanceId)?.abandoned) break;
        const recovery = recoveryOf(dag, event.stageInstanceId);
        if (recovery?.mode === "repair" && event.attempt < recovery.max_attempts) {
          const carry = checksCarry(recovery.include_failed_checks, event.failedChecks);
          set(event.stageInstanceId, {
            state: "pending",
            attempt: event.attempt,
            ...(carry !== undefined ? { carry } : {}),
          });
        } else if (recovery?.mode === "manual") {
          set(event.stageInstanceId, {
            state: "recovery_pending",
            attempt: event.attempt,
            verify: {
              reason: event.reason,
              ...(event.failedChecks !== undefined ? { failedChecks: event.failedChecks } : {}),
            },
          });
        } else {
          set(event.stageInstanceId, {
            state: "failed",
            attempt: event.attempt,
            failure: { reason: event.reason },
          });
        }
        break;
      }
      case "RecoveryDecided": {
        const inst = instances.get(event.stageInstanceId);
        if (inst?.state !== "recovery_pending") break;
        if (event.action === "stop") {
          set(event.stageInstanceId, {
            state: "failed",
            attempt: inst.attempt,
            failure: { reason: inst.verify?.reason ?? "recovery stopped" },
            recoveryStopped: true,
          });
          break;
        }
        const recovery = recoveryOf(dag, event.stageInstanceId);
        const carry: AttemptCarry = {};
        if (event.guidance !== undefined) carry.guidance = event.guidance;
        if (
          recovery?.mode === "manual" &&
          recovery.include_failed_checks === true &&
          inst.verify?.failedChecks !== undefined
        ) {
          carry.failedChecks = inst.verify.failedChecks;
        }
        set(event.stageInstanceId, {
          state: "pending",
          attempt: inst.attempt,
          forceSchedule: true,
          ...(Object.keys(carry).length > 0 ? { carry } : {}),
        });
        break;
      }
      case "RetryRequested": {
        const inst = instances.get(event.stageInstanceId);
        if (inst === undefined || inst.state !== "failed" || inst.recoveryStopped === true) break;
        reopenSkippedBecause(instances, event.stageInstanceId);
        set(event.stageInstanceId, {
          state: "pending",
          attempt: inst.attempt,
          forceSchedule: true,
        });
        break;
      }
      case "ResumeRequested": {
        const inst = instances.get(event.stageInstanceId);
        if (inst === undefined || inst.attempt !== event.attempt) break;
        const timedOut = inst.state === "failed" && isTimeoutFailure(inst.failure);
        const interrupted = inst.state === "running";
        if (!timedOut && !interrupted) break;
        reopenSkippedBecause(instances, event.stageInstanceId);
        set(event.stageInstanceId, {
          state: "running",
          attempt: inst.attempt,
          resume: { mode: "continue", answers: [] },
        });
        break;
      }
      case "StageAbandoned": {
        const inst = instances.get(event.stageInstanceId);
        if (inst === undefined || (inst.state !== "running" && inst.state !== "scheduled")) break;
        set(event.stageInstanceId, {
          state: "failed",
          attempt: inst.attempt,
          failure: { reason: STAGE_ABANDONED_REASON },
          abandoned: true,
        });
        break;
      }
      case "FunctionRouteSelected": {
        const inst = instances.get(event.stageInstanceId);
        if (inst?.state !== "succeeded") break;
        if (event.attempt !== undefined && event.attempt !== inst.attempt) break;
        set(event.stageInstanceId, { ...inst, routeSelected: [...event.nextStageIds] });
        break;
      }
      case "LoopSendBackAccepted": {
        const source = instances.get(event.sourceId);
        const sourceNode = dag?.nodes?.find((node) => node.id === event.sourceId);
        const policy = sourceNode?.feedback_loop;
        if (source?.envelope === undefined || sourceNode === undefined || policy === undefined) break;
        if (loops.get(event.sourceId)?.acceptedAttempts.has(event.sourceAttempt)) break;
        const loop = loopOf(event.sourceId);
        const route = feedbackRouteStageIds(sourceNode, event.targetId);
        const maxReplays = policy.max_replays + loop.extensions;
        const remaining = Math.max(0, maxReplays - event.replayNumber);
        const sessionMode: FeedbackSessionMode =
          policy.replay_session === "resume" ? "feedback_resume" : "new_session";
        loop.replays = Math.max(loop.replays, event.replayNumber);
        loop.active = true;
        loop.acceptedAttempts.add(event.sourceAttempt);
        loop.routeStageIds = route;
        delete loop.parked;
        for (const id of route) {
          const previous = instances.get(id);
          const attemptNumber = previous?.attempt ?? 0;
          let prior: number | undefined = attemptNumber > 0 ? attemptNumber : undefined;
          if (policy.replay_session === "resume") {
            if (!loop.origins.has(id) && prior !== undefined) loop.origins.set(id, prior);
            prior = loop.origins.get(id) ?? prior;
          }
          const feedback: FeedbackLoopContext = {
            loop_id: event.loopId,
            replay_id: event.replayId,
            source_stage_id: event.sourceId,
            target_stage_id: event.targetId,
            feedback_envelope: source.envelope,
            replay_number: event.replayNumber,
            max_replays: maxReplays,
            remaining_replays: remaining,
            is_final_replay: remaining === 0,
            replay_session: policy.replay_session,
            route_stage_ids: route,
            ...(prior !== undefined ? { prior_stage_attempt: prior } : {}),
          };
          instances.set(id, {
            state: "pending",
            attempt: attemptNumber,
            replayCarry: { feedback, sessionMode },
          });
        }
        break;
      }
      case "LoopContinued": {
        const loop = loops.get(event.sourceId);
        if (loop !== undefined) endReplay(loop);
        break;
      }
      case "AttemptRejectedAfterSuccess": {
        const inst = instances.get(event.stageInstanceId);
        if (inst?.state !== "succeeded" || inst.attempt !== event.attempt) break;
        set(event.stageInstanceId, {
          state: "failed",
          attempt: event.attempt,
          failure: { reason: event.reason, code: event.code },
        });
        const loop = loops.get(event.stageInstanceId);
        if (loop !== undefined) endReplay(loop);
        break;
      }
      case "FeedbackLoopParked": {
        const inst = instances.get(event.sourceId);
        if (inst?.state !== "succeeded" || inst.attempt !== event.sourceAttempt) break;
        loopOf(event.sourceId).parked = { sourceAttempt: event.sourceAttempt, targetId: event.targetId };
        set(event.sourceId, { ...inst, state: "feedback_pending" });
        break;
      }
      case "FeedbackLoopDecided": {
        const inst = instances.get(event.sourceId);
        const loop = loops.get(event.sourceId);
        if (inst?.state !== "feedback_pending" || loop === undefined) break;
        if (event.decision === "extend") {
          loop.extensions += 1;
          delete loop.parked;
          set(event.sourceId, { ...inst, state: "succeeded" });
        } else if (event.decision === "continue") {
          loop.settledAttempts.add(inst.attempt);
          endReplay(loop);
          set(event.sourceId, { ...inst, state: "succeeded" });
        } else {
          const maxReplays = (feedbackPolicyOf(dag, event.sourceId)?.max_replays ?? 0) + loop.extensions;
          const reason = event.reason?.trim();
          endReplay(loop);
          set(event.sourceId, {
            state: "failed",
            attempt: inst.attempt,
            failure: { reason: reason !== undefined && reason !== "" ? reason : feedbackAbandonReason(maxReplays) },
          });
        }
        break;
      }
      case "InstancesMinted": {
        if (dag === undefined) break;
        dag = applyMinted(dag, event);
        const generationId = cloneGenerationId(event.emitterId, event.emitterAttempt);
        cohorts.push({
          emitterId: event.emitterId,
          emitterAttempt: event.emitterAttempt,
          catalogChildId: event.catalogChildId,
          instanceIds: [...event.instanceIds],
          generationId,
        });
        for (const node of dag.nodes) {
          const inst = instances.get(node.id);
          if (node.needs !== event.catalogChildId || inst?.replayCarry === undefined) continue;
          instances.set(node.id, {
            ...inst,
            replayCarry: {
              ...inst.replayCarry,
              feedback: {
                ...inst.replayCarry.feedback,
                active_fork_generation_id: generationId,
                active_fork_clone_stage_ids: [...event.instanceIds],
              },
            },
          });
        }
        break;
      }
      case "SchedulingHalted":
        halt ??= { stageInstanceId: event.stageInstanceId, code: event.code, reason: event.reason };
        break;
      case "RunCancelled":
        cancelled = true;
        break;
      case "RunFinished":
        finished = event.status;
        break;
      case "RunReopened":
        finished = undefined;
        break;
      default:
        break;
    }
  }
  for (const [id, slots] of readGateWindows(events)) {
    if (slots.length === 0) continue;
    const inst = instances.get(id);
    if (
      inst === undefined ||
      inst.state === "succeeded" ||
      inst.state === "failed" ||
      inst.state === "skipped" ||
      inst.state === "feedback_pending"
    ) {
      continue;
    }
    if (slots.some((slot) => !slot.answered)) {
      set(id, { state: "waiting", attempt: inst.attempt });
      continue;
    }
    instances.set(id, {
      ...inst,
      resume: {
        mode: "answers",
        answers: slots.map((slot): GateAnswer => ({ gateId: slot.gateId, answer: slot.answer })),
      },
    });
  }
  return { instances, cohorts, loops, halt, cancelled, finished };
}

function toScheduleState(state: InstanceState | undefined): StageScheduleState {
  switch (state) {
    case undefined:
    case "pending":
      return "pending";
    case "scheduled":
    case "running":
    case "recovery_pending":
      return "active";
    case "feedback_pending":
      return "waiting";
    case "waiting":
    case "succeeded":
    case "failed":
    case "skipped":
      return state;
  }
}

function sortCommands(pipeline: EnginePipeline, ids: string[]): string[] {
  const index = new Map(pipeline.dag.nodes.map((n) => [n.id, n.stageIndex]));
  return [...new Set(ids)].sort(
    (a, b) => (index.get(a) ?? 0) - (index.get(b) ?? 0) || (a < b ? -1 : a > b ? 1 : 0),
  );
}

/** A failure stops new scheduling unless a still-live stage takes `failed` on its edge. */
function failureAccepted(
  pipeline: EnginePipeline,
  failedId: string,
  states: ReadonlyMap<string, StageScheduleState>,
): boolean {
  for (const node of pipeline.dag.nodes) {
    const edge = predecessorEdges(node).find((e) => e.id === failedId);
    if (!edge?.on.includes("failed")) continue;
    const state = states.get(node.id);
    if (state !== undefined && state !== "skipped") return true;
  }
  return false;
}

type RouteIfPass = {
  /** Single-parent children whose `if` missed, in the order the current engine records them. */
  skips: Array<{ id: string; cause: string }>;
  /** The first succeeded stage with a child whose `if` field is missing from its payload. */
  missingParentId?: string;
};

/**
 * Evaluates every `if` edge of every succeeded stage against its payload. A miss on
 * a child with that one parent skips it. A missing field stops the pass: the skips
 * found before it stay, as in the current engine.
 */
function routeIfPass(
  pipeline: EnginePipeline,
  states: ReadonlyMap<string, StageScheduleState>,
  envelopes: ReadonlyMap<string, StageEnvelope>,
  held: ReadonlySet<string>,
): RouteIfPass {
  const { dag } = pipeline;
  const skips: RouteIfPass["skips"] = [];
  for (const parent of dag.nodes) {
    if (states.get(parent.id) !== "succeeded") continue;
    const envelope = envelopes.get(parent.id);
    if (envelope === undefined) continue;
    for (const childId of dag.childrenOf[parent.id] ?? []) {
      if (held.has(childId)) continue;
      const child = dag.nodes.find((node) => node.id === childId);
      if (child === undefined) continue;
      if (classifyInboundAfterSuccess(child, parent.id, envelope.payload) === "missing_field") {
        return { skips, missingParentId: parent.id };
      }
      if (states.get(childId) === "pending" && isEagerSingleParentIfSkip(child, parent.id, envelope.payload)) {
        skips.push({ id: childId, cause: parent.id });
      }
    }
  }
  return { skips };
}

/**
 * The stages a feedback loop holds: every descendant of a source whose send-back is
 * unresolved, parked for a human, or being replayed. Held stages are neither scheduled nor skipped.
 */
function heldByFeedback(pipeline: EnginePipeline, folded: FoldedRun): { held: Set<string>; sources: Set<string> } {
  const held = new Set<string>();
  const sources = new Set<string>();
  for (const node of pipeline.dag.nodes) {
    if (node.feedback_loop === undefined) continue;
    const inst = folded.instances.get(node.id);
    const loop = folded.loops.get(node.id);
    const unresolved =
      inst?.state === "succeeded" &&
      inst.envelope?.feedback_loop?.action === "send_back" &&
      node.ancestors.includes(inst.envelope.feedback_loop.target) &&
      loop?.settledAttempts.has(inst.attempt) !== true;
    // A source that failed for good no longer holds: the failure rules skip what follows it.
    if (!((loop?.active === true && inst?.state !== "failed") || inst?.state === "feedback_pending" || unresolved)) continue;
    sources.add(node.id);
    for (const id of postSourceStageIds(pipeline.dag, node.id)) held.add(id);
  }
  return { held, sources };
}

/** `AcceptSendBack`, `RejectAfterSuccess`, `ParkSendBack` or `ContinueLoop` for each succeeded loop source that needs one. */
function feedbackCommands(pipeline: EnginePipeline, folded: FoldedRun): Array<[string, Command]> {
  const out: Array<[string, Command]> = [];
  /** The source another loop already holds, or the one a command earlier in this pass is about to take. */
  let holder = pipeline.dag.nodes.find((candidate) => {
    const inst = folded.instances.get(candidate.id);
    return (
      candidate.feedback_loop !== undefined &&
      ((folded.loops.get(candidate.id)?.active === true && inst?.state !== "failed") || inst?.state === "feedback_pending")
    );
  })?.id;
  for (const node of pipeline.dag.nodes) {
    const policy = node.feedback_loop;
    const inst = folded.instances.get(node.id);
    if (policy === undefined || inst?.state !== "succeeded" || inst.envelope === undefined) continue;
    const loop = folded.loops.get(node.id);
    const action = inst.envelope.feedback_loop;
    if (action?.action === "send_back") {
      if (loop?.acceptedAttempts.has(inst.attempt) === true || loop?.settledAttempts.has(inst.attempt) === true) continue;
      if (!node.ancestors.includes(action.target)) continue;
      if (holder !== undefined && holder !== node.id) {
        out.push([
          node.id,
          {
            type: "RejectAfterSuccess",
            stageInstanceId: node.id,
            attempt: inst.attempt,
            code: "FEEDBACK_LOOP_ACTIVE",
            reason: feedbackLoopActiveReason(holder),
          },
        ]);
        continue;
      }
      const replayNumber = (loop?.replays ?? 0) + 1;
      const maxReplays = policy.max_replays + (loop?.extensions ?? 0);
      const loopId = feedbackLoopId(node.id);
      if (replayNumber <= maxReplays) {
        out.push([
          node.id,
          {
            type: "AcceptSendBack",
            sourceId: node.id,
            sourceAttempt: inst.attempt,
            targetId: action.target,
            loopId,
            replayId: feedbackReplayId(node.id, replayNumber),
            replayNumber,
          },
        ]);
        holder = node.id;
      } else if (policy.on_max_replays === "wait_for_human") {
        holder = node.id;
        out.push([
          node.id,
          { type: "ParkSendBack", sourceId: node.id, sourceAttempt: inst.attempt, loopId, targetId: action.target },
        ]);
      } else {
        out.push([
          node.id,
          {
            type: "RejectAfterSuccess",
            stageInstanceId: node.id,
            attempt: inst.attempt,
            code: "FEEDBACK_MAX_REPLAYS",
            reason: feedbackMaxReplaysReason(maxReplays),
          },
        ]);
      }
    } else if (loop?.active === true) {
      out.push([node.id, { type: "ContinueLoop", sourceId: node.id, sourceAttempt: inst.attempt, loopId: feedbackLoopId(node.id) }]);
    }
  }
  return out;
}

function mintCommands(
  pipeline: EnginePipeline,
  folded: FoldedRun,
  states: ReadonlyMap<string, StageScheduleState>,
): Command[] {
  const { dag } = pipeline;
  const out: Command[] = [];
  for (const node of dag.nodes) {
    if (node.clone_array_field === undefined) continue;
    const inst = folded.instances.get(node.id);
    if (inst?.state !== "succeeded" || inst.envelope === undefined || inst.envelope.status !== "success") continue;
    if (folded.cohorts.some((c) => c.emitterId === node.id && c.emitterAttempt === inst.attempt)) continue;
    let result: MintResult;
    try {
      result = mint(dag, node.id, inst.envelope);
    } catch (error) {
      result = { kind: "error", reason: error instanceof Error ? error.message : String(error) };
    }
    if (result.kind === "none") continue;
    if (result.kind === "error") {
      out.push({
        type: "RejectAfterSuccess",
        stageInstanceId: node.id,
        attempt: inst.attempt,
        code: "CLONE_MINT_FAILED",
        reason: result.reason,
      });
      continue;
    }
    if (node.routeFunction !== undefined && inst.routeSelected?.includes(result.catalogChildId) !== true) continue;
    out.push({
      type: "MintInstances",
      emitterId: node.id,
      emitterAttempt: inst.attempt,
      catalogChildId: result.catalogChildId,
      instanceIds: result.instanceIds,
    });
    for (const cohort of folded.cohorts) {
      if (cohort.emitterId !== node.id) continue;
      for (const id of cohort.instanceIds) {
        const state = states.get(id);
        if (state === "pending" || state === "failed") {
          out.push({ type: "SkipStage", stageInstanceId: id, reason: "superseded" });
        }
      }
    }
  }
  return out;
}

/**
 * The stages an emitter's cohort holds: its clone children, and the Joins reading them,
 * until the emitter's current success has minted. A replayed Join must not run on the old cohort.
 */
function heldByCohort(pipeline: EnginePipeline, folded: FoldedRun): Set<string> {
  const { dag } = pipeline;
  const held = new Set<string>();
  for (const node of dag.nodes) {
    if (node.clone_array_field === undefined) continue;
    const inst = folded.instances.get(node.id);
    const settled =
      inst?.state === "succeeded" &&
      (inst.envelope?.status !== "success" || folded.cohorts.some((c) => c.emitterId === node.id && c.emitterAttempt === inst.attempt));
    if (settled) continue;
    const definitions = new Set<string>();
    for (const childId of dag.childrenOf[node.id] ?? []) {
      held.add(childId);
      definitions.add(dag.nodes.find((n) => n.id === childId)?.definition_id ?? childId);
    }
    for (const candidate of dag.nodes) {
      if (predecessorEdges(candidate).some((edge) => definitions.has(edge.id))) held.add(candidate.id);
    }
  }
  return held;
}

/** The first instance of each cohort starts without waiting for the cohort before it. */
function cohortStarters(folded: FoldedRun): Set<string> {
  return new Set(folded.cohorts.flatMap((cohort) => cohort.instanceIds.slice(0, 1)));
}

/**
 * Pure: what the run does next, given the pipeline and its event log.
 * Commands come back ordered by `stageIndex`, then `stageInstanceId`.
 * No concurrency limit here; the engine loop applies it.
 */
export function decide(input: EnginePipeline, events: readonly StoredRunEvent[]): Command[] {
  const folded = foldRunState(events);
  if (folded.finished !== undefined) return [];
  const pipeline: EnginePipeline = { dag: effectiveDag(input, events) };
  const { dag } = pipeline;

  const states = new Map<string, StageScheduleState>();
  const envelopes = new Map<string, StageEnvelope>();
  let active = 0;
  for (const node of dag.nodes) {
    const inst = folded.instances.get(node.id);
    states.set(node.id, toScheduleState(inst?.state));
    if (inst?.state === "scheduled" || (inst?.state === "running" && inst.resume === undefined)) {
      active += 1;
    }
    if (inst?.state === "succeeded" && inst.envelope !== undefined) {
      envelopes.set(node.id, inst.envelope);
    }
  }

  if (folded.cancelled) {
    const failedCause = dag.nodes.find((n) => states.get(n.id) === "failed")?.id;
    const skips: Command[] = [];
    for (const id of sortCommands(
      pipeline,
      dag.nodes
        .filter((n) => {
          const state = folded.instances.get(n.id)?.state;
          return state === undefined || state === "pending" || state === "scheduled";
        })
        .map((n) => n.id),
    )) {
      skips.push({
        type: "SkipStage",
        stageInstanceId: id,
        reason: "operator",
        ...(failedCause !== undefined ? { causeStageInstanceId: failedCause } : {}),
      });
    }
    if (skips.length > 0) return skips;
    return active === 0 ? [{ type: "FinishRun", status: "cancelled" }] : [];
  }

  const mints = mintCommands(pipeline, folded, states);
  if (mints.length > 0) return mints;

  const failureHalted = dag.nodes.some(
    (n) =>
      states.get(n.id) === "failed" &&
      !cloneFailureContinuesSchedule(dag, n.id, envelopes) &&
      !failureAccepted(pipeline, n.id, states),
  );
  const schedulingHalted = folded.halt !== undefined;
  const halted = failureHalted || schedulingHalted;
  const { held, sources: holdingSources } = heldByFeedback(pipeline, folded);

  const selections = new Map<string, string[]>();
  for (const node of dag.nodes) {
    const inst = folded.instances.get(node.id);
    if (inst?.state === "succeeded" && inst.routeSelected !== undefined) {
      selections.set(node.id, inst.routeSelected);
    }
  }

  const routeSkips = new Map<string, string>();
  let haltCommand: Command | undefined;
  if (!schedulingHalted) {
    const pass = routeIfPass(pipeline, states, envelopes, held);
    for (const skip of pass.skips) if (!routeSkips.has(skip.id)) routeSkips.set(skip.id, skip.cause);
    if (pass.missingParentId !== undefined) {
      haltCommand = {
        type: "HaltScheduling",
        stageInstanceId: pass.missingParentId,
        code: "ROUTE_IF_FIELD_MISSING",
        reason: `stage "${pass.missingParentId}": route if field missing from payload`,
      };
    } else {
      for (const node of dag.nodes) {
        const chosen = selections.get(node.id);
        if (node.routeFunction === undefined || chosen === undefined) continue;
        const selected = new Set(chosen);
        for (const childId of dag.childrenOf[node.id] ?? []) {
          if (held.has(childId)) continue;
          if (functionSelectionReleases(dag, childId, selected)) continue;
          if (states.get(childId) === "pending" && !routeSkips.has(childId)) {
            routeSkips.set(childId, node.id);
          }
        }
      }
    }
  }

  const skipIds = pickStalledJoinSkips(dag, states, envelopes, selections);
  const upstreamFailed = new Map<string, string>();
  const walkStates = new Map(states);
  const routeCascade = new Map<string, string>();
  for (const id of routeSkips.keys()) walkStates.set(id, "skipped");
  for (const root of sortCommands(pipeline, [...routeSkips.keys()])) {
    skipRejectedNeedDependents(dag, root, walkStates, "skipped", (id) => {
      walkStates.set(id, "skipped");
      routeCascade.set(id, root);
    });
  }
  for (const failed of sortCommands(
    pipeline,
    dag.nodes.filter((n) => states.get(n.id) === "failed").map((n) => n.id),
  )) {
    skipRejectedNeedDependents(dag, failed, walkStates, "failed", (id) => {
      walkStates.set(id, "skipped");
      upstreamFailed.set(id, failed);
    });
  }
  const cloneSkipped = new Set<string>();
  for (const failed of sortCommands(
    pipeline,
    dag.nodes.filter((n) => states.get(n.id) === "failed").map((n) => n.id),
  )) {
    if (!cloneFailureContinuesSchedule(dag, failed, envelopes)) continue;
    for (const id of cloneFailFastSkipIds(dag, failed, envelopes)) {
      if (states.get(id) !== "pending" || upstreamFailed.has(id)) continue;
      upstreamFailed.set(id, failed);
      cloneSkipped.add(id);
    }
  }
  const cohortHold = heldByCohort(pipeline, folded);
  const starters = cohortStarters(folded);
  const readyIds = halted || haltCommand !== undefined
    ? []
    : dag.nodes
        .filter(
          (n) =>
            states.get(n.id) === "pending" &&
            !held.has(n.id) &&
            !cohortHold.has(n.id) &&
            !cloneSkipped.has(n.id) &&
            joinAllowsRun(dag, n.id, states, envelopes, selections) &&
            (starters.has(n.id) || cloneScheduleAllowsRun(dag, n.id, states, envelopes)),
        )
        .map((n) => n.id);

  const commands: Command[] = [];
  const kind = new Map<string, Command>();
  for (const id of skipIds) {
    if (held.has(id)) continue;
    const cause = joinStallCause(pipeline, id, folded);
    kind.set(id, {
      type: "SkipStage",
      stageInstanceId: id,
      reason: "join_stalled",
      ...(cause !== undefined ? { causeStageInstanceId: cause } : {}),
    });
  }
  for (const [id, cause] of [...routeSkips, ...routeCascade]) {
    if (held.has(id)) continue;
    kind.set(id, {
      type: "SkipStage",
      stageInstanceId: id,
      reason: "route_not_taken",
      causeStageInstanceId: cause,
    });
  }
  for (const [id, cause] of upstreamFailed) {
    if (held.has(id)) continue;
    kind.set(id, {
      type: "SkipStage",
      stageInstanceId: id,
      reason: "upstream_failed",
      causeStageInstanceId: cause,
    });
  }
  for (const id of readyIds) {
    const inst = folded.instances.get(id);
    const attempt = (inst?.attempt ?? 0) + 1;
    kind.set(id, scheduleStage(id, attempt, carryOf(inst)));
  }
  for (const node of dag.nodes) {
    const inst = folded.instances.get(node.id);
    if (inst?.forceSchedule !== true || inst.state !== "pending") continue;
    kind.set(node.id, scheduleStage(node.id, inst.attempt + 1, carryOf(inst)));
  }
  for (const node of dag.nodes) {
    const inst = folded.instances.get(node.id);
    if (inst?.resume === undefined) continue;
    kind.set(node.id, {
      type: "ResumeAttempt",
      stageInstanceId: node.id,
      attempt: inst.attempt,
      mode: inst.resume.mode,
      answers: inst.resume.answers,
    });
  }
  if (!schedulingHalted) {
    for (const node of dag.nodes) {
      const inst = folded.instances.get(node.id);
      if (node.routeFunction === undefined || haltCommand !== undefined) continue;
      if (holdingSources.has(node.id)) continue;
      if (inst?.state !== "succeeded" || inst.envelope?.status !== "success") continue;
      if (inst.routeSelected !== undefined) continue;
      kind.set(node.id, { type: "SelectRoute", stageInstanceId: node.id, attempt: inst.attempt });
    }
  }
  if (!halted) {
    for (const [id, command] of feedbackCommands(pipeline, folded)) kind.set(id, command);
  }
  for (const id of sortCommands(pipeline, [...kind.keys()])) commands.push(kind.get(id)!);
  if (haltCommand !== undefined) commands.push(haltCommand);

  if (commands.length > 0 || active > 0) return commands;
  if (
    dag.nodes.some((n) => {
      const state = folded.instances.get(n.id)?.state;
      return state === "waiting" || state === "recovery_pending" || state === "feedback_pending";
    })
  ) {
    return [];
  }

  const anyFailed = dag.nodes.some((n) => states.get(n.id) === "failed");
  const anyLeft = dag.nodes.some((n) => states.get(n.id) === "pending");
  return [{ type: "FinishRun", status: anyFailed || anyLeft || schedulingHalted ? "failed" : "succeeded" }];
}
