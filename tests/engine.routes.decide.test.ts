import { describe, expect, it } from "vitest";
import { decide, foldRunState, type Command, type EnginePipeline } from "../src/engine/decide.js";
import type { RunEvent, StoredRunEvent } from "../src/engine/events.js";
import { deepFreeze, loadEnginePipeline } from "./helpers/engineHarness.js";

function stored(events: RunEvent[]): StoredRunEvent[] {
  return events.map((event, index) => ({
    runId: "run-1",
    seq: index + 1,
    at: `2026-01-01T00:00:${String(index).padStart(2, "0")}.000Z`,
    v: 1,
    event,
  }));
}

function started(pipeline: EnginePipeline): RunEvent {
  return { type: "RunStarted", pipelineId: "fixture", revision: null, dag: pipeline.dag };
}

function succeeded(
  stageInstanceId: string,
  payload?: Record<string, unknown>,
  attempt = 1,
): RunEvent[] {
  return [
    { type: "StageScheduled", stageInstanceId, attempt },
    { type: "AttemptStarted", stageInstanceId, attempt },
    {
      type: "AttemptSucceeded",
      stageInstanceId,
      attempt,
      envelope: { status: "success", summary: `${stageInstanceId} done`, artifacts: [], ...(payload ? { payload } : {}) },
    },
  ];
}

const types = (commands: Command[]) => commands.map((c) => c.type);

describe("decide: function routes", () => {
  it("asks for a selection once the stage succeeded and holds the children back", async () => {
    const pipeline = await loadEnginePipeline("function-route");
    const events = stored([started(pipeline), ...succeeded("choose")]);
    expect(decide(pipeline, events)).toEqual([{ type: "SelectRoute", stageInstanceId: "choose", attempt: 1 }]);
  });

  it("asks again until the selection is in the log, then never", async () => {
    const pipeline = await loadEnginePipeline("function-route");
    const before = stored([started(pipeline), ...succeeded("choose")]);
    expect(decide(pipeline, before)).toEqual(decide(pipeline, before));
    const after = stored([
      started(pipeline),
      ...succeeded("choose"),
      { type: "FunctionRouteSelected", stageInstanceId: "choose", attempt: 1, nextStageIds: ["left"] },
    ]);
    expect(types(decide(pipeline, after))).not.toContain("SelectRoute");
  });

  it("schedules the selected child and skips the rest as route_not_taken", async () => {
    const pipeline = await loadEnginePipeline("function-route");
    const events = stored([
      started(pipeline),
      ...succeeded("choose"),
      { type: "FunctionRouteSelected", stageInstanceId: "choose", attempt: 1, nextStageIds: ["left"] },
    ]);
    expect(decide(pipeline, events)).toEqual([
      { type: "ScheduleStage", stageInstanceId: "left", attempt: 1 },
      { type: "SkipStage", stageInstanceId: "right", reason: "route_not_taken", causeStageInstanceId: "choose" },
    ]);
  });

  it("skips every child when the selection is empty, and finishes the run", async () => {
    const pipeline = await loadEnginePipeline("function-route");
    const selected = stored([
      started(pipeline),
      ...succeeded("choose"),
      { type: "FunctionRouteSelected", stageInstanceId: "choose", attempt: 1, nextStageIds: [] },
    ]);
    expect(decide(pipeline, selected)).toEqual([
      { type: "SkipStage", stageInstanceId: "left", reason: "route_not_taken", causeStageInstanceId: "choose" },
      { type: "SkipStage", stageInstanceId: "right", reason: "route_not_taken", causeStageInstanceId: "choose" },
    ]);
    const skipped = stored([
      ...selected.map((e) => e.event),
      { type: "StageSkipped", stageInstanceId: "left", reason: "route_not_taken", causeStageInstanceId: "choose" },
      { type: "StageSkipped", stageInstanceId: "right", reason: "route_not_taken", causeStageInstanceId: "choose" },
    ]);
    expect(decide(pipeline, skipped)).toEqual([{ type: "FinishRun", status: "succeeded" }]);
  });

  it("reads a selection written without an attempt as the current attempt's", async () => {
    const pipeline = await loadEnginePipeline("function-route");
    const events = stored([
      started(pipeline),
      ...succeeded("choose"),
      { type: "FunctionRouteSelected", stageInstanceId: "choose", nextStageIds: ["right"] },
    ]);
    expect(types(decide(pipeline, events))).toEqual(["SkipStage", "ScheduleStage"]);
    expect(foldRunState(events).instances.get("choose")?.routeSelected).toEqual(["right"]);
  });

  it("selects again for a later succeeded attempt; the earlier attempt's choice does not carry over", async () => {
    const pipeline = await loadEnginePipeline("function-route");
    const events = stored([
      started(pipeline),
      ...succeeded("choose"),
      { type: "FunctionRouteSelected", stageInstanceId: "choose", attempt: 1, nextStageIds: ["left"] },
      { type: "AttemptStarted", stageInstanceId: "choose", attempt: 2 },
      {
        type: "AttemptSucceeded",
        stageInstanceId: "choose",
        attempt: 2,
        envelope: { status: "success", summary: "again", artifacts: [] },
      },
    ]);
    expect(decide(pipeline, events)).toEqual([{ type: "SelectRoute", stageInstanceId: "choose", attempt: 2 }]);
  });

  it("ignores a selection recorded for another attempt", async () => {
    const pipeline = await loadEnginePipeline("function-route");
    const events = stored([
      started(pipeline),
      ...succeeded("choose"),
      { type: "FunctionRouteSelected", stageInstanceId: "choose", attempt: 7, nextStageIds: ["left"] },
    ]);
    expect(decide(pipeline, events)).toEqual([{ type: "SelectRoute", stageInstanceId: "choose", attempt: 1 }]);
  });

  it("schedules nothing new after a failed selection and finishes the run failed", async () => {
    const pipeline = await loadEnginePipeline("function-route");
    const events = stored([
      started(pipeline),
      ...succeeded("choose"),
      {
        type: "SchedulingHalted",
        stageInstanceId: "choose",
        code: "FUNCTION_ROUTE_FAILED",
        reason: 'routing failed for stage "choose": boom',
      },
    ]);
    expect(decide(pipeline, events)).toEqual([{ type: "FinishRun", status: "failed" }]);
  });
});

describe("decide: if edges", () => {
  it("schedules both children when the if fires", async () => {
    const pipeline = await loadEnginePipeline("route-if-eq");
    const events = stored([started(pipeline), ...succeeded("triage", { severity: "high" })]);
    expect(decide(pipeline, events)).toEqual([
      { type: "ScheduleStage", stageInstanceId: "page", attempt: 1 },
      { type: "ScheduleStage", stageInstanceId: "notify", attempt: 1 },
    ]);
  });

  it("skips the gated child as route_not_taken when the if misses", async () => {
    const pipeline = await loadEnginePipeline("route-if-eq");
    const events = stored([started(pipeline), ...succeeded("triage", { severity: "low" })]);
    expect(decide(pipeline, events)).toEqual([
      { type: "SkipStage", stageInstanceId: "page", reason: "route_not_taken", causeStageInstanceId: "triage" },
      { type: "ScheduleStage", stageInstanceId: "notify", attempt: 1 },
    ]);
  });

  it("fires two ifs that both match; it is not first-match-wins", async () => {
    const pipeline = await loadEnginePipeline("route-if-two-match");
    const events = stored([started(pipeline), ...succeeded("triage", { severity: "high", escalate: true })]);
    expect(decide(pipeline, events).map((c) => c.type === "ScheduleStage" && c.stageInstanceId)).toEqual([
      "page",
      "notify",
    ]);
  });

  it("halts on a missing field and starts none of the stage's children", async () => {
    const pipeline = await loadEnginePipeline("route-if-eq");
    const events = stored([started(pipeline), ...succeeded("triage", { unrelated: 1 })]);
    expect(decide(pipeline, events)).toEqual([
      {
        type: "HaltScheduling",
        stageInstanceId: "triage",
        code: "ROUTE_IF_FIELD_MISSING",
        reason: 'stage "triage": route if field missing from payload',
      },
    ]);
  });

  it("schedules nothing new after the halt and does not halt twice", async () => {
    const pipeline = await loadEnginePipeline("route-if-eq");
    const halted = stored([
      started(pipeline),
      ...succeeded("triage", { unrelated: 1 }),
      {
        type: "SchedulingHalted",
        stageInstanceId: "triage",
        code: "ROUTE_IF_FIELD_MISSING",
        reason: 'stage "triage": route if field missing from payload',
      },
    ]);
    expect(decide(pipeline, halted)).toEqual([{ type: "FinishRun", status: "failed" }]);
    expect(foldRunState(halted).halt?.code).toBe("ROUTE_IF_FIELD_MISSING");
  });

  it("evaluates a failed parent's edges never", async () => {
    const pipeline = await loadEnginePipeline("route-if-eq");
    const events = stored([
      started(pipeline),
      { type: "StageScheduled", stageInstanceId: "triage", attempt: 1 },
      { type: "AttemptStarted", stageInstanceId: "triage", attempt: 1 },
      { type: "AttemptFailed", stageInstanceId: "triage", attempt: 1, reason: "boom" },
    ]);
    expect(types(decide(pipeline, events))).toEqual(["SkipStage", "SkipStage"]);
    expect(decide(pipeline, events).every((c) => c.type === "SkipStage" && c.reason === "upstream_failed")).toBe(true);
  });

  it("skips the descendants of a skipped child with the same reason", async () => {
    const base = await loadEnginePipeline("linear-explicit");
    const pipeline: EnginePipeline = structuredClone(base);
    const gated = pipeline.dag.nodes.find((n) => n.id === "design-doc")!;
    gated.needsEdges = gated.needsEdges.map((edge) => ({ ...edge, if: { field: "go", op: "eq", value: true } }));
    const events = stored([started(pipeline), ...succeeded("clarify", { go: false })]);
    expect(decide(pipeline, events)).toEqual([
      { type: "SkipStage", stageInstanceId: "design-doc", reason: "route_not_taken", causeStageInstanceId: "clarify" },
      {
        type: "SkipStage",
        stageInstanceId: "implementation-plan",
        reason: "route_not_taken",
        causeStageInstanceId: "design-doc",
      },
    ]);
  });

  it("decides a join from the parents' payloads: one fires, one misses", async () => {
    const pipeline = await loadEnginePipeline("route-if-join");
    const events = stored([
      started(pipeline),
      ...succeeded("kickoff"),
      ...succeeded("write", { ready: true }),
      ...succeeded("draw", { complete: false }),
    ]);
    expect(decide(pipeline, events)).toEqual([
      { type: "SkipStage", stageInstanceId: "assemble", reason: "join_stalled" },
    ]);
  });

  it("does not change its answer or its inputs when replayed over every prefix", async () => {
    const pipeline = deepFreeze(await loadEnginePipeline("route-if-eq"));
    const events = deepFreeze(
      stored([
        started(pipeline),
        ...succeeded("triage", { severity: "low" }),
        { type: "StageSkipped", stageInstanceId: "page", reason: "route_not_taken", causeStageInstanceId: "triage" },
        ...succeeded("notify"),
      ]),
    );
    for (let n = 0; n <= events.length; n += 1) {
      expect(decide(pipeline, events.slice(0, n))).toEqual(decide(pipeline, events.slice(0, n)));
    }
  });
});
