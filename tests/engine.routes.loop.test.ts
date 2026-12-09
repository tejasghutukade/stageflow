import { describe, expect, it } from "vitest";
import { decide, type EnginePipeline } from "../src/engine/decide.js";
import { runEngine } from "../src/engine/engineLoop.js";
import { EngineError } from "../src/engine/errors.js";
import type { RunEventStore } from "../src/engine/eventStore.js";
import type { NewRunEvent, RunEvent, StoredRunEvent } from "../src/engine/events.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import {
  deepFreeze,
  fixedClock,
  loadEnginePipeline,
  newRunStore,
  orderingViolations,
  runScenario,
  scriptedExecutor,
  scriptedRoutePort,
  summarizeLog,
} from "./helpers/engineHarness.js";

const typesOf = (events: StoredRunEvent[]) => events.map(({ event }) => event.type);

/** Replaying every prefix of a recorded log is deterministic and leaves the inputs untouched. */
function expectPure(pipeline: EnginePipeline, events: StoredRunEvent[]): void {
  const frozen = deepFreeze(structuredClone(events));
  deepFreeze(pipeline);
  for (let n = 0; n <= frozen.length; n += 1) {
    const prefix = frozen.slice(0, n);
    expect(decide(pipeline, prefix)).toEqual(decide(pipeline, prefix));
  }
  expect(frozen).toEqual(events);
}

describe("runEngine: function routes", () => {
  it("throws ENGINE_ROUTE_PORT_MISSING before appending anything", async () => {
    const pipeline = await loadEnginePipeline("function-route");
    const { store, runId } = newRunStore();
    const error = await runScenario({ pipeline, store }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(EngineError);
    expect((error as EngineError).code).toBe("ENGINE_ROUTE_PORT_MISSING");
    expect((error as EngineError).details).toEqual(["choose"]);
    expect(await store.read(LOCAL_OWNER, runId)).toEqual([]);
  });

  it("needs no port for a pipeline without a routing function", async () => {
    const pipeline = await loadEnginePipeline("route-if-eq");
    const result = await runScenario({ pipeline });
    expect(result.status).toBe("failed");
  });

  it("records the selection, runs the chosen child and skips the other", async () => {
    const pipeline = await loadEnginePipeline("function-route");
    const routes = scriptedRoutePort({ choose: [{ status: "selected", nextStageIds: ["left"] }] });
    const result = await runScenario({ pipeline, routes });
    expect(result.status).toBe("succeeded");
    expect(routes.calls).toEqual([{ stageInstanceId: "choose", attempt: 1, children: ["left", "right"] }]);
    const summary = summarizeLog(pipeline, result.events);
    expect(summary.ran).toEqual(["choose", "left"]);
    expect(summary.skipped).toEqual(["right"]);
    expect(result.events.map(({ event }) => event).find((e) => e.type === "FunctionRouteSelected")).toEqual({
      type: "FunctionRouteSelected",
      stageInstanceId: "choose",
      attempt: 1,
      nextStageIds: ["left"],
    });
    const skip = result.events.map(({ event }) => event).find((e) => e.type === "StageSkipped");
    expect(skip).toEqual({
      type: "StageSkipped",
      stageInstanceId: "right",
      reason: "route_not_taken",
      causeStageInstanceId: "choose",
    });
    const order = typesOf(result.events);
    expect(order.indexOf("FunctionRouteSelected")).toBeGreaterThan(order.indexOf("AttemptSucceeded"));
    const leftScheduled = result.events.findIndex(
      ({ event }) => event.type === "StageScheduled" && event.stageInstanceId === "left",
    );
    expect(leftScheduled).toBeGreaterThan(order.indexOf("FunctionRouteSelected"));
    expect(orderingViolations(pipeline, result.events)).toEqual([]);
    expectPure(pipeline, result.events);
  });

  it("holds the children back until the selection is made", async () => {
    const pipeline = await loadEnginePipeline("function-route");
    const { store, runId } = newRunStore();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const inner = scriptedRoutePort();
    const routes = {
      async select(input: Parameters<typeof inner.select>[0]) {
        await gate;
        return inner.select(input);
      },
    };
    const running = runScenario({ pipeline, store, routes });
    for (let i = 0; i < 50 && inner.calls.length === 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      const seen = await store.read(LOCAL_OWNER, runId);
      if (seen.some(({ event }) => event.type === "AttemptSucceeded")) break;
    }
    await new Promise((resolve) => setTimeout(resolve, 30));
    const midway = await store.read(LOCAL_OWNER, runId);
    expect(midway.some(({ event }) => event.type === "AttemptSucceeded")).toBe(true);
    expect(
      midway.some(({ event }) => event.type === "StageScheduled" && event.stageInstanceId !== "choose"),
    ).toBe(false);
    release();
    const result = await running;
    expect(result.status).toBe("succeeded");
    expect(summarizeLog(pipeline, result.events).ran).toEqual(["choose", "left", "right"]);
  });

  it("selects nothing and finishes with both children skipped", async () => {
    const pipeline = await loadEnginePipeline("function-route");
    const routes = scriptedRoutePort({ choose: [{ status: "selected", nextStageIds: [] }] });
    const result = await runScenario({ pipeline, routes });
    expect(result.status).toBe("succeeded");
    expect(summarizeLog(pipeline, result.events).skipped).toEqual(["left", "right"]);
  });

  it("halts the run when the port answers an error", async () => {
    const pipeline = await loadEnginePipeline("function-route");
    const routes = scriptedRoutePort({ choose: [{ status: "error", code: "exception", message: "boom" }] });
    const result = await runScenario({ pipeline, routes });
    expect(result.status).toBe("failed");
    const halted = result.events.map(({ event }) => event).find((e) => e.type === "SchedulingHalted");
    expect(halted).toEqual({
      type: "SchedulingHalted",
      stageInstanceId: "choose",
      code: "FUNCTION_ROUTE_FAILED",
      reason: 'routing failed for stage "choose": boom',
    });
    const summary = summarizeLog(pipeline, result.events);
    expect(summary.ran).toEqual(["choose"]);
    expect(summary.neverStarted).toEqual(["left", "right"]);
    expect(routes.calls).toHaveLength(1);
    expectPure(pipeline, result.events);
  });

  it("halts with the code when the error has no message, and when the port throws", async () => {
    const pipeline = await loadEnginePipeline("function-route");
    const coded = await runScenario({
      pipeline,
      routes: scriptedRoutePort({ choose: [{ status: "error", code: "invalid_output" }] }),
    });
    expect(coded.events.map(({ event }) => event).find((e) => e.type === "SchedulingHalted")).toMatchObject({
      reason: 'routing failed for stage "choose": invalid_output',
    });
    const thrown = await runScenario({ pipeline, routes: scriptedRoutePort({ choose: ["throw"] }) });
    expect(thrown.status).toBe("failed");
    expect(thrown.events.map(({ event }) => event).find((e) => e.type === "SchedulingHalted")).toMatchObject({
      code: "FUNCTION_ROUTE_FAILED",
      reason: 'routing failed for stage "choose": route port boom',
    });
  });

  describe("restart", () => {
    async function stoppedAfterSuccess(withSelection: boolean) {
      const pipeline = await loadEnginePipeline("function-route");
      const { store, runId } = newRunStore();
      const clock = fixedClock();
      const events: RunEvent[] = [
        { type: "RunStarted", pipelineId: "fixture", revision: null, dag: pipeline.dag },
        { type: "StageScheduled", stageInstanceId: "choose", attempt: 1 },
        { type: "AttemptStarted", stageInstanceId: "choose", attempt: 1 },
        {
          type: "AttemptSucceeded",
          stageInstanceId: "choose",
          attempt: 1,
          envelope: { status: "success", summary: "choose done", artifacts: [] },
        },
        ...(withSelection
          ? [
              {
                type: "FunctionRouteSelected" as const,
                stageInstanceId: "choose",
                attempt: 1,
                nextStageIds: ["right"],
              },
            ]
          : []),
      ];
      const stamped: NewRunEvent[] = events.map((event) => ({ at: clock(), event }));
      await store.append(LOCAL_OWNER, runId, 0, stamped);
      return { pipeline, store, runId };
    }

    it("calls select once for a stage that succeeded but was not yet routed, then finishes", async () => {
      const { pipeline, store } = await stoppedAfterSuccess(false);
      const routes = scriptedRoutePort({ choose: [{ status: "selected", nextStageIds: ["left"] }] });
      const executor = scriptedExecutor();
      const result = await runScenario({ pipeline, store, routes, executor });
      expect(result.status).toBe("succeeded");
      expect(routes.calls).toHaveLength(1);
      expect(executor.calls.map((c) => c.stageInstanceId)).toEqual(["left"]);
      expectPure(pipeline, result.events);
    });

    it("does not call select again once the selection is in the log", async () => {
      const { pipeline, store } = await stoppedAfterSuccess(true);
      const routes = scriptedRoutePort();
      const executor = scriptedExecutor();
      const result = await runScenario({ pipeline, store, routes, executor });
      expect(result.status).toBe("succeeded");
      expect(routes.calls).toEqual([]);
      expect(executor.calls.map((c) => c.stageInstanceId)).toEqual(["right"]);
      expect(summarizeLog(pipeline, result.events).skipped).toEqual(["left"]);
    });

    it("keeps the first halt when a run restarts after SchedulingHalted", async () => {
      const pipeline = await loadEnginePipeline("function-route");
      const first = await runScenario({
        pipeline,
        routes: scriptedRoutePort({ choose: [{ status: "error", message: "boom" }] }),
      });
      const routes = scriptedRoutePort();
      const again = await runEngine({
        owner: LOCAL_OWNER,
        runId: "run-1",
        pipeline,
        pipelineId: "fixture",
        revision: null,
        store: first.store as RunEventStore,
        executor: scriptedExecutor(),
        routes,
        clock: fixedClock(),
        maxActiveStages: 8,
        signal: new AbortController().signal,
      });
      expect(again.status).toBe("failed");
      expect(routes.calls).toEqual([]);
    });
  });
});

describe("runEngine: if edges", () => {
  it("runs the gated child when the if fires and skips it when it misses", async () => {
    const pipeline = await loadEnginePipeline("route-if-eq");
    const fires = await runScenario({
      pipeline,
      executor: scriptedExecutor({ outcomes: { triage: { payload: { severity: "high" } } } }),
    });
    expect(fires.status).toBe("succeeded");
    expect(summarizeLog(pipeline, fires.events).ran).toEqual(["notify", "page", "triage"]);
    const misses = await runScenario({
      pipeline,
      executor: scriptedExecutor({ outcomes: { triage: { payload: { severity: "low" } } } }),
    });
    expect(misses.status).toBe("succeeded");
    const summary = summarizeLog(pipeline, misses.events);
    expect(summary.ran).toEqual(["notify", "triage"]);
    expect(summary.skipped).toEqual(["page"]);
    expectPure(pipeline, misses.events);
  });

  it("halts on a missing field, starts no child of that stage and fails the run", async () => {
    const pipeline = await loadEnginePipeline("route-if-eq");
    const result = await runScenario({ pipeline });
    expect(result.status).toBe("failed");
    expect(result.events.map(({ event }) => event).find((e) => e.type === "SchedulingHalted")).toEqual({
      type: "SchedulingHalted",
      stageInstanceId: "triage",
      code: "ROUTE_IF_FIELD_MISSING",
      reason: 'stage "triage": route if field missing from payload',
    });
    const summary = summarizeLog(pipeline, result.events);
    expect(summary.ran).toEqual(["triage"]);
    expect(summary.neverStarted).toEqual(["notify", "page"]);
    expect(typesOf(result.events).filter((type) => type === "SchedulingHalted")).toHaveLength(1);
    expectPure(pipeline, result.events);
  });

  it("lets a running sibling finish after the halt", async () => {
    const pipeline = await loadEnginePipeline("route-if-join");
    const result = await runScenario({
      pipeline,
      executor: scriptedExecutor({
        outcomes: { write: { payload: { unrelated: true } }, draw: { payload: { complete: true } } },
        delayMs: { write: 30 },
      }),
    });
    expect(result.status).toBe("failed");
    const summary = summarizeLog(pipeline, result.events);
    expect(summary.ran).toEqual(["draw", "kickoff", "write"]);
    expect(summary.neverStarted).toEqual(["assemble"]);
    expect(
      result.events.some(({ event }) => event.type === "AttemptSucceeded" && event.stageInstanceId === "draw"),
    ).toBe(true);
  });
});
