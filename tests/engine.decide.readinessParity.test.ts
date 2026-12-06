import { describe, expect, it } from "vitest";
import { decide } from "../src/engine/decide.js";
import { RUN_EVENT_VERSION, type RunEvent, type StoredRunEvent } from "../src/engine/events.js";
import { failureIsAccepted } from "../src/runtime/cloneSchedule.js";
import {
  deriveStatusFromStages,
  findUnhandledFailedStage,
  type RunPipelineDagSnapshot,
  type StageSnapshot,
} from "../src/runstore/port.js";
import type { ResolvedPipelineStageNode } from "../src/types/pipeline.js";

function node(
  id: string,
  stageIndex: number,
  extra: Partial<ResolvedPipelineStageNode> = {},
): ResolvedPipelineStageNode {
  return { id, needs: null, needsEdges: [], ancestors: [], stageIndex, ...extra };
}

function dagOf(nodes: ResolvedPipelineStageNode[]): RunPipelineDagSnapshot {
  return {
    nodes,
    roots: nodes.filter((n) => n.needsEdges.length === 0).map((n) => n.id),
    childrenOf: {},
    stage_ids: nodes.map((n) => n.id),
  };
}

function log(events: RunEvent[]): StoredRunEvent[] {
  return events.map((event, i) => ({
    runId: "run",
    seq: i + 1,
    at: "2026-01-01T00:00:00Z",
    v: RUN_EVENT_VERSION,
    event,
  }));
}

function failed(id: string): RunEvent[] {
  return [
    { type: "StageScheduled", stageInstanceId: id, attempt: 1 },
    { type: "AttemptStarted", stageInstanceId: id, attempt: 1 },
    { type: "AttemptFailed", stageInstanceId: id, attempt: 1, reason: "boom" },
  ];
}

function succeeded(id: string): RunEvent[] {
  return [
    { type: "StageScheduled", stageInstanceId: id, attempt: 1 },
    { type: "AttemptStarted", stageInstanceId: id, attempt: 1 },
    {
      type: "AttemptSucceeded",
      stageInstanceId: id,
      attempt: 1,
      envelope: { status: "success", summary: "ok", artifacts: [] },
    },
  ];
}

function snap(id: string, status: StageSnapshot["status"]): StageSnapshot {
  return { stage_id: id, status, events: [], envelope: null, artifacts: [], attempt_count: 1 };
}

const ACCEPT_ALL = ["succeeded", "failed", "skipped"] as const;

describe("decide() versus the scheduler and run-store failure rules", () => {
  it("decide matches an accepting edge by instance id only; the scheduler and the store also match the definition id", () => {
    const dag = dagOf([
      node("work#1", 0, { definition_id: "work" }),
      node("after", 1, {
        needs: null,
        needsEdges: [{ id: "work", on: [...ACCEPT_ALL] }],
      }),
      node("other", 2),
    ]);
    const events = log([
      { type: "RunStarted", pipelineId: "p", revision: null, dag },
      ...failed("work#1"),
    ]);

    expect(decide({ dag }, events)).toEqual([{ type: "FinishRun", status: "failed" }]);

    const states = new Map([
      ["work#1", "failed" as const],
      ["after", "pending" as const],
      ["other", "pending" as const],
    ]);
    expect(failureIsAccepted(dag, "work#1", states)).toBe(true);

    const stages = [snap("work#1", "failed"), snap("after", "pending")];
    expect(findUnhandledFailedStage(stages, dag)).toBeUndefined();
  });

  it("decide treats a pending accepting join as accepting; the store needs the join stage to exist and not be skipped", () => {
    const dag = dagOf([
      node("work", 0),
      node("after", 1, { needsEdges: [{ id: "work", on: [...ACCEPT_ALL] }] }),
      node("other", 2),
    ]);
    const events = log([
      { type: "RunStarted", pipelineId: "p", revision: null, dag },
      ...failed("work"),
    ]);

    expect(decide({ dag }, events)).toEqual([
      { type: "ScheduleStage", stageInstanceId: "other", attempt: 1 },
    ]);

    expect(findUnhandledFailedStage([snap("work", "failed")], dag)?.stage_id).toBe("work");
    expect(
      findUnhandledFailedStage([snap("work", "failed"), snap("after", "skipped")], dag)?.stage_id,
    ).toBe("work");
    expect(
      findUnhandledFailedStage([snap("work", "failed"), snap("after", "pending")], dag),
    ).toBeUndefined();
  });

  it("decide finishes failed when any stage failed, even an accepted failure; the store derives succeeded", () => {
    const dag = dagOf([
      node("work", 0),
      node("after", 1, { needsEdges: [{ id: "work", on: [...ACCEPT_ALL] }] }),
    ]);
    const events = log([
      { type: "RunStarted", pipelineId: "p", revision: null, dag },
      ...failed("work"),
      ...succeeded("after"),
    ]);

    expect(decide({ dag }, events)).toEqual([{ type: "FinishRun", status: "failed" }]);

    expect(
      deriveStatusFromStages([snap("work", "failed"), snap("after", "succeeded")], dag),
    ).toBe("succeeded");
  });
});
