import { predecessorEdges } from "../config/pipelineNeeds.js";
import {
  joinAllowsRun,
  pickStalledJoinSkips,
  type StageScheduleState,
} from "../config/joinReadiness.js";
import { skipRejectedNeedDependents } from "../runtime/cloneSchedule.js";
import type { RunPipelineDagSnapshot } from "../runstore/port.js";
import type { StageEnvelope } from "../types/envelope.js";
import type { StageGateKind } from "../types/stage.js";
import type { StoredRunEvent } from "./events.js";

export type EnginePipeline = { dag: RunPipelineDagSnapshot };

export type GateRef = { gateId: string; kind: StageGateKind; prompt: unknown };

export type GateAnswer = { gateId: string; answer: unknown };

export type Command =
  | { type: "ScheduleStage"; stageInstanceId: string; attempt: number }
  | {
      type: "SkipStage";
      stageInstanceId: string;
      reason: "join_stalled" | "upstream_failed";
      causeStageInstanceId?: string;
    }
  | {
      type: "ResumeAttempt";
      stageInstanceId: string;
      attempt: number;
      answers: GateAnswer[];
    }
  | { type: "FinishRun"; status: "succeeded" | "failed" | "cancelled" };

export type InstanceState =
  | "pending"
  | "scheduled"
  | "running"
  | "waiting"
  | "succeeded"
  | "failed"
  | "skipped";

export type FoldedInstance = {
  state: InstanceState;
  attempt: number;
  envelope?: StageEnvelope;
  /** Set when every gate opened since the last resume of this attempt has an answer. */
  resume?: { answers: GateAnswer[] };
};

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
  cancelled: boolean;
  finished: "succeeded" | "failed" | "cancelled" | undefined;
};

/** Folds the log into per-instance state. Pure; never mutates `events`. */
export function foldRunState(events: readonly StoredRunEvent[]): FoldedRun {
  const instances = new Map<string, FoldedInstance>();
  let cancelled = false;
  let finished: FoldedRun["finished"];
  const set = (id: string, next: FoldedInstance) => {
    instances.set(id, next);
  };
  for (const { event } of events) {
    switch (event.type) {
      case "StageScheduled":
        set(event.stageInstanceId, { state: "scheduled", attempt: event.attempt });
        break;
      case "AttemptStarted":
        set(event.stageInstanceId, { state: "running", attempt: event.attempt });
        break;
      case "AttemptSucceeded":
        set(event.stageInstanceId, {
          state: "succeeded",
          attempt: event.attempt,
          envelope: event.envelope,
        });
        break;
      case "AttemptFailed":
        set(event.stageInstanceId, { state: "failed", attempt: event.attempt });
        break;
      case "StageSkipped":
        set(event.stageInstanceId, {
          state: "skipped",
          attempt: instances.get(event.stageInstanceId)?.attempt ?? 0,
        });
        break;
      case "RunCancelled":
        cancelled = true;
        break;
      case "RunFinished":
        finished = event.status;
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
      resume: { answers: slots.map((slot): GateAnswer => ({ gateId: slot.gateId, answer: slot.answer })) },
    });
  }
  return { instances, cancelled, finished };
}

function toScheduleState(state: InstanceState | undefined): StageScheduleState {
  switch (state) {
    case undefined:
    case "pending":
      return "pending";
    case "scheduled":
    case "running":
      return "active";
    default:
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

  const halted = dag.nodes.some(
    (n) => states.get(n.id) === "failed" && !failureAccepted(pipeline, n.id, states),
  );

  const selections = new Map<string, string[]>();
  const skipIds = pickStalledJoinSkips(dag, states, envelopes, selections);
  const upstreamFailed = new Map<string, string>();
  const walkStates = new Map(states);
  for (const failed of sortCommands(
    pipeline,
    dag.nodes.filter((n) => states.get(n.id) === "failed").map((n) => n.id),
  )) {
    skipRejectedNeedDependents(dag, failed, walkStates, "failed", (id) => {
      walkStates.set(id, "skipped");
      upstreamFailed.set(id, failed);
    });
  }
  const readyIds = halted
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
    kind.set(id, { type: "SkipStage", stageInstanceId: id, reason: "join_stalled" });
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
    const attempt = (folded.instances.get(id)?.attempt ?? 0) + 1;
    kind.set(id, { type: "ScheduleStage", stageInstanceId: id, attempt });
  }
  for (const node of dag.nodes) {
    const inst = folded.instances.get(node.id);
    if (inst?.resume === undefined) continue;
    kind.set(node.id, {
      type: "ResumeAttempt",
      stageInstanceId: node.id,
      attempt: inst.attempt,
      answers: inst.resume.answers,
    });
  }
  for (const id of sortCommands(pipeline, [...kind.keys()])) commands.push(kind.get(id)!);

  if (commands.length > 0 || active > 0) return commands;
  if (dag.nodes.some((n) => folded.instances.get(n.id)?.state === "waiting")) return [];

  const anyFailed = dag.nodes.some((n) => states.get(n.id) === "failed");
  const anyLeft = dag.nodes.some((n) => states.get(n.id) === "pending");
  return [{ type: "FinishRun", status: anyFailed || anyLeft ? "failed" : "succeeded" }];
}
