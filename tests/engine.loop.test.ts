import { describe, expect, it } from "vitest";
import { EngineError } from "../src/engine/errors.js";
import { runEngine } from "../src/engine/engineLoop.js";
import { RunEventStoreError, type RunEventStore } from "../src/engine/eventStore.js";
import { unsupportedEngineFeatures } from "../src/engine/support.js";
import type { RunEvent } from "../src/engine/events.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import {
  okEnvelope,
  fixedClock,
  loadEnginePipeline,
  newRunStore,
  runScenario,
  scriptedExecutor,
  summarizeLog,
  waitUntil,
} from "./helpers/engineHarness.js";

describe("runEngine: unsupported features", () => {
  it("refuses a legacy fork snapshot with ENGINE_UNSUPPORTED_FEATURE and leaves the log empty", async () => {
    const base = await loadEnginePipeline("linear-explicit");
    const pipeline = {
      dag: {
        ...base.dag,
        nodes: base.dag.nodes.map((node, index) =>
          index === 0 ? { ...node, fork: { select: "one" as const, allow_none: false } } : node,
        ),
      },
    };
    expect(unsupportedEngineFeatures(pipeline)).toEqual(["fork"]);
    const { store, runId } = newRunStore();
    const executor = scriptedExecutor();
    const error = await runScenario({ pipeline, store, executor }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(EngineError);
    expect((error as EngineError).code).toBe("ENGINE_UNSUPPORTED_FEATURE");
    expect((error as EngineError).details).toContain("fork");
    expect(await store.read(LOCAL_OWNER, runId)).toEqual([]);
    expect(executor.calls).toEqual([]);
  });

  it("supports every linear, DAG, feedback-loop and Clone Chain fixture", async () => {
    for (const fixture of [
      "linear-explicit",
      "route-linear",
      "diamond-fan-in",
      "diamond-fan-in-accepted",
      "diamond-fan-in-reversed",
      "parallel-five-fork",
      "parallel-track-fanout",
      "two-sequential-forks-join",
      "route-if-ops",
      "route-if-join",
      "feedback-loop",
      "feedback-loop-wait-human",
      "route-loop-basic",
      "route-loop-new-session",
      "route-loop-wait-human",
      "route-if-all-gated-loop",
      "clone-chain-smallest",
      "clone-chain-parallel",
      "clone-chain-sequential",
      "clone-chain-loop-from-join",
    ]) {
      expect(unsupportedEngineFeatures(await loadEnginePipeline(fixture))).toEqual([]);
    }
  });
});

describe("runEngine: resume", () => {
  it("continues a log whose host died mid-run without rerunning finished stages", async () => {
    const pipeline = await loadEnginePipeline("diamond-fan-in");
    const { store, runId } = newRunStore();

    const first = scriptedExecutor({ outcomes: { research: "hang" } });
    void runEngine({
      owner: LOCAL_OWNER,
      runId,
      pipeline,
      pipelineId: "fixture",
      revision: null,
      store,
      executor: first,
      clock: fixedClock(),
      maxActiveStages: 4,
      signal: new AbortController().signal,
    });
    await waitUntil(async () => {
      const events = await store.read(LOCAL_OWNER, runId);
      return first.hung === 1 && events.some((e) => e.event.type === "AttemptSucceeded" && e.event.stageInstanceId === "validation");
    });

    const second = scriptedExecutor();
    const resumed = await runScenario({ pipeline, store, executor: second, runId });
    expect(resumed.status).toBe("succeeded");

    const succeeded = resumed.events.flatMap(({ event }) => (event.type === "AttemptSucceeded" ? [event.stageInstanceId] : []));
    expect([...succeeded].sort()).toEqual(["clarify", "research", "synthesize", "validation"]);
    const finishedRuns = [...first.completed, ...second.completed].sort();
    expect(finishedRuns).toEqual(["clarify", "research", "synthesize", "validation"]);
    expect(second.calls.map((c) => c.stageInstanceId)).not.toContain("clarify");
    expect(second.calls.map((c) => c.stageInstanceId)).not.toContain("validation");
    expect(resumed.events.filter((e) => e.event.type === "RunStarted")).toHaveLength(1);
  });

  it("resuming a cancelled log fails its unfinished attempt instead of running it again", async () => {
    const pipeline = await loadEnginePipeline("linear-explicit");
    const { store, runId } = newRunStore();
    const clock = fixedClock();
    const log: RunEvent[] = [
      { type: "RunStarted", pipelineId: "fixture", revision: null, dag: pipeline.dag },
      { type: "StageScheduled", stageInstanceId: "clarify", attempt: 1 },
      { type: "AttemptStarted", stageInstanceId: "clarify", attempt: 1 },
      { type: "RunCancelled" },
    ];
    await store.append(LOCAL_OWNER, runId, 0, log.map((event) => ({ at: clock(), event })));
    const executor = scriptedExecutor();
    const result = await runScenario({ pipeline, store, executor, runId });
    expect(result.status).toBe("cancelled");
    expect(executor.calls).toEqual([]);
    expect(result.events.slice(4).map((e) => e.event)).toEqual([
      { type: "AttemptFailed", stageInstanceId: "clarify", attempt: 1, reason: "run cancelled", code: "CANCELLED" },
      { type: "StageSkipped", stageInstanceId: "design-doc", reason: "operator", causeStageInstanceId: "clarify" },
      { type: "StageSkipped", stageInstanceId: "implementation-plan", reason: "operator", causeStageInstanceId: "clarify" },
      { type: "RunFinished", status: "cancelled" },
    ]);
  });

  it("resuming a log with skipped parents records the stalled join as skipped", async () => {
    const pipeline = await loadEnginePipeline("diamond-fan-in");
    const { store, runId } = newRunStore();
    const clock = fixedClock();
    const log: RunEvent[] = [
      { type: "RunStarted", pipelineId: "fixture", revision: null, dag: pipeline.dag },
      { type: "StageScheduled", stageInstanceId: "clarify", attempt: 1 },
      { type: "AttemptStarted", stageInstanceId: "clarify", attempt: 1 },
      { type: "AttemptSucceeded", stageInstanceId: "clarify", attempt: 1, envelope: okEnvelope("ok") },
      { type: "StageSkipped", stageInstanceId: "research", reason: "route_not_taken" },
      { type: "StageSkipped", stageInstanceId: "validation", reason: "route_not_taken" },
    ];
    await store.append(LOCAL_OWNER, runId, 0, log.map((event) => ({ at: clock(), event })));
    const executor = scriptedExecutor();
    const result = await runScenario({ pipeline, store, executor, runId });
    expect(result.status).toBe("succeeded");
    expect(executor.calls).toEqual([]);
    expect(result.events.slice(6).map((e) => e.event)).toEqual([
      { type: "StageSkipped", stageInstanceId: "synthesize", reason: "join_stalled" },
      { type: "RunFinished", status: "succeeded" },
    ]);
  });

  it("returns the recorded status for a finished run without appending", async () => {
    const pipeline = await loadEnginePipeline("linear-explicit");
    const done = await runScenario({ pipeline });
    const again = await runScenario({ pipeline, store: done.store, executor: scriptedExecutor() });
    expect(again.status).toBe("succeeded");
    expect(again.events).toHaveLength(done.events.length);
    expect(again.executor.calls).toEqual([]);
  });
});

describe("runEngine: loop behavior", () => {
  it("records a throwing executor as AttemptFailed EXECUTOR_ERROR", async () => {
    const pipeline = await loadEnginePipeline("linear-explicit");
    const result = await runScenario({ pipeline, executor: scriptedExecutor({ outcomes: { clarify: "throw" } }) });
    expect(result.status).toBe("failed");
    const failed = result.events.find((e) => e.event.type === "AttemptFailed")?.event;
    expect(failed).toMatchObject({ stageInstanceId: "clarify", code: "EXECUTOR_ERROR" });
    expect(JSON.stringify(failed)).not.toContain("boom");
  });

  it("keeps the failure code and reason an executor reports", async () => {
    const pipeline = await loadEnginePipeline("linear-explicit");
    const executor = scriptedExecutor({ outcomes: { clarify: { fail: "model said no", code: "MODEL_REFUSED" } } });
    const result = await runScenario({ pipeline, executor });
    expect(result.events.find((e) => e.event.type === "AttemptFailed")?.event).toMatchObject({
      reason: "model said no",
      code: "MODEL_REFUSED",
    });
  });

  it("retries an append that hits EVENT_SEQ_CONFLICT instead of failing", async () => {
    const pipeline = await loadEnginePipeline("linear-explicit");
    const { store, runId } = newRunStore();
    let injected = 0;
    const flaky: RunEventStore = {
      lastSeq: (o, r) => store.lastSeq(o, r),
      read: (o, r, opts) => store.read(o, r, opts),
      append: async (o, r, expected, events) => {
        if (events[0]?.event.type === "AttemptSucceeded" && injected < 3) {
          injected += 1;
          throw new RunEventStoreError("EVENT_SEQ_CONFLICT", r);
        }
        return store.append(o, r, expected, events);
      },
    };
    const result = await runEngine({
      owner: LOCAL_OWNER,
      runId,
      pipeline,
      pipelineId: "fixture",
      revision: null,
      store: flaky,
      executor: scriptedExecutor(),
      clock: fixedClock(),
      maxActiveStages: 2,
      signal: new AbortController().signal,
    });
    expect(result.status).toBe("succeeded");
    expect(injected).toBe(3);
  });

  it("retries a StageScheduled batch that hits EVENT_SEQ_CONFLICT", async () => {
    const pipeline = await loadEnginePipeline("parallel-five-fork");
    const { store, runId } = newRunStore();
    let injected = 0;
    const flaky: RunEventStore = {
      lastSeq: (o, r) => store.lastSeq(o, r),
      read: (o, r, opts) => store.read(o, r, opts),
      append: async (o, r, expected, events) => {
        if (events[0]?.event.type === "StageScheduled" && injected < 2) {
          injected += 1;
          throw new RunEventStoreError("EVENT_SEQ_CONFLICT", r);
        }
        return store.append(o, r, expected, events);
      },
    };
    const executor = scriptedExecutor();
    const result = await runEngine({
      owner: LOCAL_OWNER,
      runId,
      pipeline,
      pipelineId: "fixture",
      revision: null,
      store: flaky,
      executor,
      clock: fixedClock(),
      maxActiveStages: 8,
      signal: new AbortController().signal,
    });
    expect(result.status).toBe("succeeded");
    expect(injected).toBe(2);
    expect(executor.calls).toHaveLength(6);
  });

  it("many parallel attempts settling together all land in the log", async () => {
    const pipeline = await loadEnginePipeline("parallel-five-fork");
    const result = await runScenario({ pipeline });
    expect(result.status).toBe("succeeded");
    expect(summarizeLog(pipeline, result.events).ran).toHaveLength(6);
    expect(result.events.map((e) => e.seq)).toEqual(result.events.map((_, i) => i + 1));
  });

  it("cancels: RunCancelled, running attempts aborted and recorded, then RunFinished cancelled", async () => {
    const pipeline = await loadEnginePipeline("parallel-five-fork");
    const controller = new AbortController();
    const delayMs = Object.fromEntries(
      ["a", "b", "c", "d", "e"].map((x) => [`parallel-branch-${x}`, 10_000]),
    );
    const executor = scriptedExecutor({ delayMs });
    const run = runScenario({ pipeline, executor, maxActiveStages: 2, signal: controller.signal });
    await waitUntil(() => executor.calls.length >= 3);
    controller.abort();
    const result = await run;
    expect(result.status).toBe("cancelled");
    const types = result.events.map((e) => e.event.type);
    expect(types.indexOf("RunCancelled")).toBeGreaterThan(-1);
    expect(types.at(-1)).toBe("RunFinished");
    expect(result.events.at(-1)?.event).toEqual({ type: "RunFinished", status: "cancelled" });
    expect(executor.aborted).toHaveLength(2);
    const afterCancel = result.events.slice(types.indexOf("RunCancelled"));
    expect(afterCancel.some((e) => e.event.type === "StageScheduled")).toBe(false);
    expect(summarizeLog(pipeline, result.events).neverStarted).toHaveLength(0);
    expect(summarizeLog(pipeline, result.events).skipped).toHaveLength(3);
  });

  it("a signal aborted before the first event still records the run as cancelled", async () => {
    const pipeline = await loadEnginePipeline("linear-explicit");
    const controller = new AbortController();
    controller.abort();
    const executor = scriptedExecutor();
    const result = await runScenario({ pipeline, executor, signal: controller.signal });
    expect(result.status).toBe("cancelled");
    expect(result.events.map((e) => e.event.type)).toEqual([
      "RunStarted",
      "RunCancelled",
      "StageSkipped",
      "StageSkipped",
      "StageSkipped",
      "RunFinished",
    ]);
    expect(executor.calls).toEqual([]);
  });

  it("when the loop throws, running attempts are aborted and their outcomes are not recorded", async () => {
    const pipeline = await loadEnginePipeline("parallel-five-fork");
    const { store, runId } = newRunStore();
    let failReads = false;
    const broken: RunEventStore = {
      lastSeq: (o, r) => store.lastSeq(o, r),
      read: async (o, r, opts) => {
        if (failReads) throw new RunEventStoreError("EVENT_STORAGE_FAILED", r);
        return store.read(o, r, opts);
      },
      append: async (o, r, expected, events) => {
        const result = await store.append(o, r, expected, events);
        if (events.filter((e) => e.event.type === "AttemptStarted").length === 5) failReads = true;
        return result;
      },
    };
    const executor = scriptedExecutor({
      delayMs: Object.fromEntries(["a", "b", "c", "d", "e"].map((x) => [`parallel-branch-${x}`, 10_000])),
    });
    const error = await runEngine({
      owner: LOCAL_OWNER,
      runId,
      pipeline,
      pipelineId: "fixture",
      revision: null,
      store: broken,
      executor,
      clock: fixedClock(),
      maxActiveStages: 8,
      signal: new AbortController().signal,
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RunEventStoreError);
    await waitUntil(() => executor.aborted.length === 5);
    const events = await store.read(LOCAL_OWNER, runId);
    const outcomes = events.flatMap(({ event }) =>
      event.type === "AttemptFailed" || event.type === "AttemptSucceeded" ? [event.stageInstanceId] : [],
    );
    expect(outcomes).toEqual(["clarify"]);
  });

  it.each([0, -1, 1.5, Number.NaN, Number.NEGATIVE_INFINITY])("rejects a maxActiveStages of %s", async (limit) => {
    const pipeline = await loadEnginePipeline("linear-explicit");
    const error = await runScenario({ pipeline, maxActiveStages: limit }).catch((e: unknown) => e);
    expect((error as EngineError).code).toBe("ENGINE_INVALID_INPUT");
  });
});
