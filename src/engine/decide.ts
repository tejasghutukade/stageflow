import { isStageTimeoutReason } from "../agent/stageTimeout.js";
import { predecessorEdges } from "../config/pipelineNeeds.js";
import {
  classifyInboundAfterSuccess,
  isEagerSingleParentIfSkip,
  joinAllowsRun,
  pickStalledJoinSkips,
  type StageScheduleState,
} from "../config/joinReadiness.js";
import { skipRejectedNeedDependents } from "../runtime/cloneSchedule.js";
import { functionSelectionReleases } from "../runtime/functionRouteSelection.js";
import type { RunPipelineDagSnapshot } from "../runstore/port.js";
import type { RecoveryPolicy } from "../types/completion.js";
import type { StageEnvelope } from "../types/envelope.js";
import type { StageGateKind } from "../types/stage.js";
import type { StoredRunEvent } from "./events.js";

/** The reason the current engine records when an operator abandons a running stage. */
export const STAGE_ABANDONED_REASON = "process_interrupted: operator abandoned stage";

export type SchedulingHaltCode = "ROUTE_IF_FIELD_MISSING" | "FUNCTION_ROUTE_FAILED";

export type AttemptCarry = { failedChecks?: unknown; guidance?: string };

export type EnginePipeline = { dag: RunPipelineDagSnapshot };

export type GateRef = { gateId: string; kind: StageGateKind; prompt: unknown };

export type GateAnswer = { gateId: string; answer: unknown };

export type Command =
  | { type: "ScheduleStage"; stageInstanceId: string; attempt: number; carry?: AttemptCarry }
  | {
      type: "SkipStage";
      stageInstanceId: string;
      reason: "join_stalled" | "upstream_failed" | "route_not_taken";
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
  | { type: "FinishRun"; status: "succeeded" | "failed" | "cancelled" };

export type InstanceState =
  | "pending"
  | "scheduled"
  | "running"
  | "waiting"
  | "recovery_pending"
  | "succeeded"
  | "failed"
  | "skipped";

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
      instances.set(id, { state: "pending", attempt: inst.attempt });
    }
  }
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
  let dag: RunPipelineDagSnapshot | undefined;
  let cancelled = false;
  let halt: FoldedRun["halt"];
  let finished: FoldedRun["finished"];
  const set = (id: string, next: FoldedInstance) => {
    instances.set(id, next);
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
      inst.state === "skipped"
    ) {
      continue;
    }
    if (slots.some((slot) => !slot.answered)) {
      instances.set(id, { state: "waiting", attempt: inst.attempt });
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
  return { instances, halt, cancelled, finished };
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
): RouteIfPass {
  const { dag } = pipeline;
  const skips: RouteIfPass["skips"] = [];
  for (const parent of dag.nodes) {
    if (states.get(parent.id) !== "succeeded") continue;
    const envelope = envelopes.get(parent.id);
    if (envelope === undefined) continue;
    for (const childId of dag.childrenOf[parent.id] ?? []) {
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
 * Pure: what the run does next, given the pipeline and its event log.
 * Commands come back ordered by `stageIndex`, then `stageInstanceId`.
 * No concurrency limit here; the engine loop applies it.
 */
export function decide(pipeline: EnginePipeline, events: readonly StoredRunEvent[]): Command[] {
  const { dag } = pipeline;
  const folded = foldRunState(events);
  if (folded.finished !== undefined) return [];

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
    return active === 0 ? [{ type: "FinishRun", status: "cancelled" }] : [];
  }

  const failureHalted = dag.nodes.some(
    (n) => states.get(n.id) === "failed" && !failureAccepted(pipeline, n.id, states),
  );
  const schedulingHalted = folded.halt !== undefined;
  const halted = failureHalted || schedulingHalted;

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
    const pass = routeIfPass(pipeline, states, envelopes);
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
  const readyIds = halted || haltCommand !== undefined
    ? []
    : dag.nodes
        .filter(
          (n) =>
            states.get(n.id) === "pending" &&
            joinAllowsRun(dag, n.id, states, envelopes, selections),
        )
        .map((n) => n.id);

  const commands: Command[] = [];
  const kind = new Map<string, Command>();
  for (const id of skipIds) {
    const cause = joinStallCause(pipeline, id, folded);
    kind.set(id, {
      type: "SkipStage",
      stageInstanceId: id,
      reason: "join_stalled",
      ...(cause !== undefined ? { causeStageInstanceId: cause } : {}),
    });
  }
  for (const [id, cause] of [...routeSkips, ...routeCascade]) {
    kind.set(id, {
      type: "SkipStage",
      stageInstanceId: id,
      reason: "route_not_taken",
      causeStageInstanceId: cause,
    });
  }
  for (const [id, cause] of upstreamFailed) {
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
    kind.set(id, scheduleStage(id, attempt, inst?.carry));
  }
  for (const node of dag.nodes) {
    const inst = folded.instances.get(node.id);
    if (inst?.forceSchedule !== true || inst.state !== "pending") continue;
    kind.set(node.id, scheduleStage(node.id, inst.attempt + 1, inst.carry));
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
      if (inst?.state !== "succeeded" || inst.envelope?.status !== "success") continue;
      if (inst.routeSelected !== undefined) continue;
      kind.set(node.id, { type: "SelectRoute", stageInstanceId: node.id, attempt: inst.attempt });
    }
  }
  for (const id of sortCommands(pipeline, [...kind.keys()])) commands.push(kind.get(id)!);
  if (haltCommand !== undefined) commands.push(haltCommand);

  if (commands.length > 0 || active > 0) return commands;
  if (
    dag.nodes.some((n) => {
      const state = folded.instances.get(n.id)?.state;
      return state === "waiting" || state === "recovery_pending";
    })
  ) {
    return [];
  }

  const anyFailed = dag.nodes.some((n) => states.get(n.id) === "failed");
  const anyLeft = dag.nodes.some((n) => states.get(n.id) === "pending");
  return [{ type: "FinishRun", status: anyFailed || anyLeft || schedulingHalted ? "failed" : "succeeded" }];
}
