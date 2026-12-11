import { expandJoinParent } from "../../config/joinReadiness.js";
import { instancesOfDefinition } from "../../runstore/pipelineDagSnapshot.js";
import type { StageEnvelope } from "../../types/envelope.js";
import { effectiveDag, foldRunState, type EnginePipeline } from "../decide.js";
import type { StoredRunEvent } from "../events.js";

export type StageFinal = "succeeded" | "failed" | "skipped" | "not_started";

export type NormalisedRun = {
  /** `waiting` is a run parked for an operator decision (a feedback loop on `wait_for_human`). */
  status: "succeeded" | "failed" | "cancelled" | "waiting";
  stages: Record<string, { final: StageFinal; attempts: number; envelope?: StageEnvelope }>;
  /** Pairs [a, b] meaning a finished before b was scheduled, for every DAG edge a → b where both ran. */
  happensBefore: Array<[string, string]>;
  /** Kind counts of gates opened per stage. Stages that opened none are omitted. */
  gates: Record<string, Record<string, number>>;
  /** The reason text of a scheduling halt (a missing `if` field, a failed function route), when there was one. */
  haltReason?: string;
  /**
   * Per stage, the session mode of each attempt (`none` when the attempt had none).
   * Only stages with at least one feedback session mode are listed.
   */
  sessionModes?: Record<string, string[]>;
  /** Per feedback-loop source, the number of accepted replays. Sources with none are omitted. */
  replays?: Record<string, number>;
};

export type Difference = { field: string; current: unknown; next: unknown };

function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Every field that differs between the current engine's run and the new engine's run. */
export function compareRuns(current: NormalisedRun, next: NormalisedRun): Difference[] {
  const diffs: Difference[] = [];
  if (current.status !== next.status) {
    diffs.push({ field: "status", current: current.status, next: next.status });
  }
  const ids = [...new Set([...Object.keys(current.stages), ...Object.keys(next.stages)])].sort();
  for (const id of ids) {
    const a = current.stages[id];
    const b = next.stages[id];
    if (a === undefined || b === undefined) {
      diffs.push({ field: `stages.${id}`, current: a, next: b });
      continue;
    }
    if (a.final !== b.final) diffs.push({ field: `stages.${id}.final`, current: a.final, next: b.final });
    if (a.attempts !== b.attempts) {
      diffs.push({ field: `stages.${id}.attempts`, current: a.attempts, next: b.attempts });
    }
    if (!same(a.envelope?.payload, b.envelope?.payload)) {
      diffs.push({ field: `stages.${id}.envelope`, current: a.envelope?.payload, next: b.envelope?.payload });
    }
  }
  const key = ([a, b]: [string, string]) => `${a}->${b}`;
  const left = new Set(current.happensBefore.map(key));
  const right = new Set(next.happensBefore.map(key));
  const only = (from: Set<string>, other: Set<string>) => [...from].filter((k) => !other.has(k)).sort();
  const missingNext = only(left, right);
  const missingCurrent = only(right, left);
  if (missingNext.length > 0 || missingCurrent.length > 0) {
    diffs.push({ field: "happensBefore", current: only(left, right), next: only(right, left) });
  }
  if (!same(current.gates ?? {}, next.gates ?? {})) {
    diffs.push({ field: "gates", current: current.gates ?? {}, next: next.gates ?? {} });
  }
  if (!same(current.sessionModes ?? {}, next.sessionModes ?? {})) {
    diffs.push({ field: "sessionModes", current: current.sessionModes ?? {}, next: next.sessionModes ?? {} });
  }
  if (!same(current.replays ?? {}, next.replays ?? {})) {
    diffs.push({ field: "replays", current: current.replays ?? {}, next: next.replays ?? {} });
  }
  if (current.haltReason !== next.haltReason) {
    diffs.push({ field: "haltReason", current: current.haltReason, next: next.haltReason });
  }
  return diffs;
}

const FEEDBACK_SESSION_MODES = new Set(["feedback_resume", "new_session"]);

export function feedbackSessionModes(
  byStage: Record<string, Array<string | undefined>>,
): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const id of Object.keys(byStage).sort()) {
    const modes = (byStage[id] ?? []).map((mode) =>
      mode !== undefined && FEEDBACK_SESSION_MODES.has(mode) ? mode : "none",
    );
    if (modes.every((mode) => mode === "none")) continue;
    out[id] = modes;
  }
  return out;
}

export function gateCounts(kindsByStage: Record<string, string[]>): Record<string, Record<string, number>> {
  const out: Record<string, Record<string, number>> = {};
  for (const id of Object.keys(kindsByStage).sort()) {
    const counts: Record<string, number> = {};
    for (const kind of kindsByStage[id] ?? []) counts[kind] = (counts[kind] ?? 0) + 1;
    if (Object.keys(counts).length > 0) out[id] = counts;
  }
  return out;
}

/** Every DAG edge a → b, a Join's edges read through its clone instances, plus each sequential instance after the one before it. */
export function orderingPairs(dag: EnginePipeline["dag"]): Array<[string, string]> {
  const pairs: Array<[string, string]> = [];
  for (const node of dag.nodes) {
    for (const edge of node.needsEdges) {
      for (const parent of expandJoinParent(dag, edge.id)) pairs.push([parent, node.id]);
    }
    const emitter = typeof node.needs === "string" ? dag.nodes.find((n) => n.id === node.needs) : undefined;
    if (emitter?.clone_mode === "sequential" && node.definition_id !== undefined && node.definition_id !== node.id) {
      const siblings = instancesOfDefinition(dag, node.definition_id);
      const index = siblings.indexOf(node.id);
      if (index > 0) pairs.push([siblings[index - 1]!, node.id]);
    }
  }
  return pairs;
}

export function happensBefore(
  dag: EnginePipeline["dag"],
  finishedAt: ReadonlyMap<string, number>,
  startedAt: ReadonlyMap<string, number>,
): Array<[string, string]> {
  const pairs: Array<[string, string]> = [];
  for (const [parent, child] of orderingPairs(dag)) {
    const finished = finishedAt.get(parent);
    const started = startedAt.get(child);
    if (finished !== undefined && started !== undefined && finished <= started) pairs.push([parent, child]);
  }
  return pairs;
}

function runStatus(status: string | undefined): NormalisedRun["status"] {
  if (status === "succeeded" || status === "cancelled" || status === "waiting") return status;
  return "failed";
}

/** The next engine's event log, in the same shape the dual-engine harness compares. */
export function normaliseEngineEvents(input: {
  pipeline: EnginePipeline;
  events: readonly StoredRunEvent[];
  status?: string;
  sessionModes?: Record<string, Array<string | undefined>>;
}): NormalisedRun {
  const folded = foldRunState(input.events);
  const finalDag = effectiveDag(input.pipeline, input.events);
  const stages: NormalisedRun["stages"] = {};
  for (const node of finalDag.nodes) {
    const inst = folded.instances.get(node.id);
    const final: StageFinal =
      inst?.state === "succeeded" || inst?.state === "failed" || inst?.state === "skipped"
        ? inst.state
        : "not_started";
    stages[node.id] = {
      final,
      attempts: inst?.attempt ?? 0,
      ...(final === "succeeded" && inst?.envelope ? { envelope: inst.envelope as StageEnvelope } : {}),
    };
  }
  const finishedAt = new Map<string, number>();
  const scheduledAt = new Map<string, number>();
  const kinds: Record<string, string[]> = {};
  input.events.forEach(({ event }, index) => {
    if (event.type === "AttemptSucceeded" || event.type === "AttemptFailed" || event.type === "VerifyFailed") {
      finishedAt.set(event.stageInstanceId, index);
    }
    if (event.type === "StageScheduled" && !scheduledAt.has(event.stageInstanceId)) {
      scheduledAt.set(event.stageInstanceId, index);
    }
    if (event.type === "GateOpened") (kinds[event.stageInstanceId] ??= []).push(event.kind);
  });
  const replays: Record<string, number> = {};
  for (const { event } of input.events) {
    if (event.type === "LoopSendBackAccepted") replays[event.sourceId] = (replays[event.sourceId] ?? 0) + 1;
  }
  const sessionModes = feedbackSessionModes(input.sessionModes ?? {});
  return {
    status: runStatus(input.status ?? folded.finished),
    stages,
    happensBefore: happensBefore(finalDag, finishedAt, scheduledAt),
    gates: gateCounts(kinds),
    ...(folded.halt !== undefined ? { haltReason: folded.halt.reason } : {}),
    ...(Object.keys(sessionModes).length > 0 ? { sessionModes } : {}),
    ...(Object.keys(replays).length > 0 ? { replays } : {}),
  };
}
