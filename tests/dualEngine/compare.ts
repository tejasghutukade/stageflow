import type { StageEnvelope } from "../../src/types/envelope.js";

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
