import { describe, expect, it } from "vitest";
import { decide, type Command, type EnginePipeline } from "../src/engine/decide.js";
import type { RunEvent, StoredRunEvent } from "../src/engine/events.js";
import {
  deepFreeze,
  loadEnginePipeline,
  okEnvelope,
  orderingViolations,
  runScenario,
  scriptedExecutor,
  summarizeLog,
  type ScriptedOutcome,
} from "./helpers/engineHarness.js";

type Scenario = {
  name: string;
  fail?: string;
  /** Source rule from the current engine's tests. */
  source: string;
  delayMs?: Record<string, number>;
  maxActiveStages?: number;
  status: "succeeded" | "failed";
  ran: string[];
  skipped?: string[];
  neverStarted: string[];
};

const LATE = 60;
const ALL_OK = "tests/runtime.joinReadiness.test.ts 'AND-joins an ungated diamond only after every parent succeeded'";
const HALT = "tests/runtime.pipeline.parallel.test.ts 'AE3' and 'halted run does not start pending stages when a slot frees'";
const JOIN_FAILED = "tests/runtime.genericFanIn.schedule.test.ts 'keeps succeeded-only synthesize pending when a parent fails and fails the run'";

function linear(fixture: string): { fixture: string; scenarios: Scenario[] } {
  return {
    fixture,
    scenarios: [
      { name: "all succeed", source: ALL_OK, status: "succeeded", ran: ["clarify", "design-doc", "implementation-plan"], neverStarted: [] },
      { name: "root fails", fail: "clarify", source: HALT, status: "failed", ran: ["clarify"], skipped: ["design-doc", "implementation-plan"], neverStarted: [] },
      { name: "middle fails", fail: "design-doc", source: HALT, status: "failed", ran: ["clarify", "design-doc"], skipped: ["implementation-plan"], neverStarted: [] },
      { name: "last fails", fail: "implementation-plan", source: HALT, status: "failed", ran: ["clarify", "design-doc", "implementation-plan"], neverStarted: [] },
    ],
  };
}

function diamond(fixture: string, order: [string, string]): { fixture: string; scenarios: Scenario[] } {
  const [first, second] = order;
  const everyone = ["clarify", "research", "synthesize", "validation"];
  return {
    fixture,
    scenarios: [
      { name: "all succeed", source: ALL_OK, status: "succeeded", ran: everyone, neverStarted: [] },
      { name: "root fails", fail: "clarify", source: HALT, status: "failed", ran: ["clarify"], skipped: ["research", "synthesize", "validation"], neverStarted: [] },
      {
        name: "first fork branch fails, sibling still drains",
        fail: first,
        delayMs: { [second]: LATE },
        source: `${JOIN_FAILED}; ${HALT}`,
        status: "failed",
        ran: ["clarify", "research", "validation"],
        neverStarted: ["synthesize"],
      },
      {
        name: "second fork branch fails, sibling still drains",
        fail: second,
        delayMs: { [first]: LATE },
        source: `${JOIN_FAILED}; ${HALT}`,
        status: "failed",
        ran: ["clarify", "research", "validation"],
        neverStarted: ["synthesize"],
      },
      { name: "join fails", fail: "synthesize", source: HALT, status: "failed", ran: everyone, neverStarted: [] },
    ],
  };
}

const FIVE = ["parallel-branch-a", "parallel-branch-b", "parallel-branch-c", "parallel-branch-d", "parallel-branch-e"];
const TRACKS = ["improve-a", "improve-b", "improve-c", "report-a", "report-b", "report-c"];
const FORKS = ["branch-a", "branch-b", "clarify", "join-doc", "path-a", "path-b"];

const fixtures: Array<{ fixture: string; scenarios: Scenario[] }> = [
  linear("linear-explicit"),
  linear("route-linear"),
  diamond("diamond-fan-in", ["research", "validation"]),
  {
    ...diamond("diamond-fan-in-accepted", ["research", "validation"]),
    scenarios: diamond("diamond-fan-in-accepted", ["research", "validation"]).scenarios.map((s) => ({
      ...s,
      source: `${s.source}; tests/runtime.genericFanIn.schedule.test.ts 'keeps synthesize pending after an accepted parent failure' (on: [succeeded, failed, skipped] does not run the join over a failed parent)`,
    })),
  },
  diamond("diamond-fan-in-reversed", ["validation", "research"]),
  {
    fixture: "parallel-five-fork",
    scenarios: [
      { name: "all succeed", source: "tests/runtime.pipeline.parallel.test.ts 'AE1'", status: "succeeded", ran: ["clarify", ...FIVE].sort(), neverStarted: [] },
      { name: "root fails", fail: "clarify", source: HALT, status: "failed", ran: ["clarify"], skipped: FIVE, neverStarted: [] },
      {
        name: "one branch fails, siblings still drain",
        fail: "parallel-branch-a",
        delayMs: Object.fromEntries(FIVE.slice(1).map((id) => [id, LATE])),
        source: HALT,
        status: "failed",
        ran: ["clarify", ...FIVE].sort(),
        neverStarted: [],
      },
      {
        name: "ceiling 2: a failure stops the queued branches",
        fail: "parallel-branch-a",
        delayMs: { "parallel-branch-b": LATE },
        maxActiveStages: 2,
        source: "tests/runtime.pipeline.parallel.test.ts 'halted run does not start pending stages when a slot frees'",
        status: "failed",
        ran: ["clarify", "parallel-branch-a", "parallel-branch-b"],
        neverStarted: ["parallel-branch-c", "parallel-branch-d", "parallel-branch-e"],
      },
    ],
  },
  {
    fixture: "parallel-track-fanout",
    scenarios: [
      { name: "all succeed", source: "tests/runtime.pipeline.parallel.test.ts 'AE1'", status: "succeeded", ran: ["recon", ...TRACKS].sort(), neverStarted: [] },
      { name: "root fails", fail: "recon", source: HALT, status: "failed", ran: ["recon"], skipped: TRACKS, neverStarted: [] },
      {
        name: "a fork branch fails; its report and the other reports never start",
        fail: "improve-a",
        delayMs: { "improve-b": LATE, "improve-c": LATE },
        source: HALT,
        status: "failed",
        ran: ["recon", "improve-a", "improve-b", "improve-c"],
        skipped: ["report-a"],
        neverStarted: ["report-b", "report-c"],
      },
      {
        name: "a report fails after the other tracks finished",
        fail: "report-a",
        delayMs: { "improve-a": LATE },
        source: HALT,
        status: "failed",
        ran: ["recon", ...TRACKS].sort(),
        neverStarted: [],
      },
    ],
  },
  {
    fixture: "two-sequential-forks-join",
    scenarios: [
      { name: "all succeed", source: "tests/runtime.genericFanIn.schedule.test.ts 'keeps a join pending across two sequential fan-outs until every parent is terminal'", status: "succeeded", ran: FORKS, neverStarted: [] },
      { name: "root fails", fail: "clarify", source: HALT, status: "failed", ran: ["clarify"], skipped: ["branch-a", "branch-b", "join-doc", "path-a", "path-b"], neverStarted: [] },
      {
        name: "a join parent on the first fork fails",
        fail: "branch-a",
        delayMs: { "branch-b": LATE },
        source: JOIN_FAILED,
        status: "failed",
        ran: ["branch-a", "branch-b", "clarify"],
        neverStarted: ["join-doc", "path-a", "path-b"],
      },
      {
        name: "the second fork's emitter fails",
        fail: "branch-b",
        source: HALT,
        status: "failed",
        ran: ["branch-a", "branch-b", "clarify"],
        skipped: ["path-a", "path-b"],
        neverStarted: ["join-doc"],
      },
      {
        name: "a join parent on the second fork fails",
        fail: "path-a",
        delayMs: { "path-b": LATE },
        source: JOIN_FAILED,
        status: "failed",
        ran: ["branch-a", "branch-b", "clarify", "path-a", "path-b"],
        neverStarted: ["join-doc"],
      },
      { name: "the join fails", fail: "join-doc", source: HALT, status: "failed", ran: FORKS, neverStarted: [] },
    ],
  },
];

describe("decide through the engine loop: linear and DAG fixtures", () => {
  for (const { fixture, scenarios } of fixtures) {
    describe(fixture, () => {
      for (const s of scenarios) {
        it(s.name, async () => {
          const pipeline = await loadEnginePipeline(fixture);
          const outcomes: Record<string, ScriptedOutcome> = s.fail === undefined ? {} : { [s.fail]: { fail: "scripted failure" } };
          const executor = scriptedExecutor({ outcomes, delayMs: s.delayMs });
          const result = await runScenario({ pipeline, executor, maxActiveStages: s.maxActiveStages });
          const summary = summarizeLog(pipeline, result.events);

          // Expected values come from: s.source
          expect(result.status).toBe(s.status);
          expect(summary.ran).toEqual([...s.ran].sort());
          expect(summary.skipped).toEqual([...(s.skipped ?? [])].sort());
          expect(summary.neverStarted).toEqual([...s.neverStarted].sort());
          expect(orderingViolations(pipeline, result.events)).toEqual([]);
          expect(result.events.at(-1)?.event).toEqual({ type: "RunFinished", status: s.status });

          // Purity: replaying every prefix of the log gives the same commands, and inputs stay intact.
          const frozen = deepFreeze(structuredClone(result.events));
          deepFreeze(pipeline);
          for (let n = 0; n <= frozen.length; n += 1) {
            const prefix = frozen.slice(0, n);
            expect(decide(pipeline, prefix)).toEqual(decide(pipeline, prefix));
          }
          expect(frozen).toEqual(result.events);
        });
      }
    });

    it(`${fixture}: never runs more than 2 attempts at once with maxActiveStages 2`, async () => {
      // tests/runtime.pipeline.parallel.test.ts 'AE2: ceiling 3 with five siblings'
      const pipeline = await loadEnginePipeline(fixture);
      const delayMs = Object.fromEntries(pipeline.dag.nodes.map((n) => [n.id, 5]));
      const executor = scriptedExecutor({ delayMs });
      const result = await runScenario({ pipeline, executor, maxActiveStages: 2 });
      expect(result.status).toBe("succeeded");
      expect(executor.maxConcurrent).toBeLessThanOrEqual(2);
      expect(summarizeLog(pipeline, result.events).maxConcurrent).toBeLessThanOrEqual(2);
    });
  }

  it("parallel-five-fork reaches the ceiling of 2 and no more", async () => {
    const pipeline = await loadEnginePipeline("parallel-five-fork");
    const delayMs = Object.fromEntries(FIVE.map((id) => [id, 10]));
    const executor = scriptedExecutor({ delayMs });
    await runScenario({ pipeline, executor, maxActiveStages: 2 });
    expect(executor.maxConcurrent).toBe(2);
  });

  it("schedules a fork's branches in stageIndex order", async () => {
    // pipelineScheduler.ts sortRunnableIds: by stageIndex
    const pipeline = await loadEnginePipeline("diamond-fan-in-reversed");
    const result = await runScenario({ pipeline });
    const scheduled = result.events.flatMap(({ event }) => (event.type === "StageScheduled" ? [event.stageInstanceId] : []));
    expect(scheduled.slice(0, 3)).toEqual(["clarify", "validation", "research"]);
  });
});

describe("decide: commands", () => {
  let seq = 0;
  const log = (...events: RunEvent[]): StoredRunEvent[] =>
    events.map((event) => ({ runId: "r", seq: ++seq, at: "2026-01-01T00:00:00.000Z", v: 1 as const, event }));

  it("starts with the roots, returns nothing while stages run, and finishes once", async () => {
    const pipeline = await loadEnginePipeline("linear-explicit");
    seq = 0;
    expect(decide(pipeline, [])).toEqual([{ type: "ScheduleStage", stageInstanceId: "clarify", attempt: 1 }]);
    seq = 0;
    const running = log(
      { type: "RunStarted", pipelineId: "p", revision: null, dag: pipeline.dag },
      { type: "StageScheduled", stageInstanceId: "clarify", attempt: 1 },
      { type: "AttemptStarted", stageInstanceId: "clarify", attempt: 1 },
    );
    expect(decide(pipeline, running)).toEqual([]);
  });

  it("returns exactly one FinishRun when every stage is terminal and nothing after RunFinished", async () => {
    const pipeline = await loadEnginePipeline("linear-explicit");
    const done = await runScenario({ pipeline });
    const withoutFinish = done.events.slice(0, -1);
    expect(decide(pipeline, withoutFinish)).toEqual([{ type: "FinishRun", status: "succeeded" }]);
    expect(decide(pipeline, done.events)).toEqual([]);
  });

  it("skips a join whose parents were all skipped", async () => {
    // tests/runtime.joinReadiness.test.ts 'stalled-skips a join when every parent is skipped'
    const pipeline = await loadEnginePipeline("diamond-fan-in");
    seq = 0;
    const events = log(
      { type: "RunStarted", pipelineId: "p", revision: null, dag: pipeline.dag },
      { type: "StageScheduled", stageInstanceId: "clarify", attempt: 1 },
      { type: "AttemptStarted", stageInstanceId: "clarify", attempt: 1 },
      { type: "AttemptSucceeded", stageInstanceId: "clarify", attempt: 1, envelope: okEnvelope("ok") },
      { type: "StageSkipped", stageInstanceId: "research", reason: "route_not_taken" },
      { type: "StageSkipped", stageInstanceId: "validation", reason: "route_not_taken" },
    );
    expect(decide(pipeline, events)).toEqual([
      { type: "SkipStage", stageInstanceId: "synthesize", reason: "join_stalled" },
    ]);
  });

  it("runs a join over a skipped parent when another parent succeeded", async () => {
    // tests/runtime.joinReadiness.test.ts 'runs a join when one parent skipped'
    const pipeline = await loadEnginePipeline("diamond-fan-in");
    seq = 0;
    const events = log(
      { type: "RunStarted", pipelineId: "p", revision: null, dag: pipeline.dag },
      { type: "StageScheduled", stageInstanceId: "clarify", attempt: 1 },
      { type: "AttemptStarted", stageInstanceId: "clarify", attempt: 1 },
      { type: "AttemptSucceeded", stageInstanceId: "clarify", attempt: 1, envelope: okEnvelope("ok") },
      { type: "StageSkipped", stageInstanceId: "research", reason: "route_not_taken" },
      { type: "StageScheduled", stageInstanceId: "validation", attempt: 1 },
      { type: "AttemptStarted", stageInstanceId: "validation", attempt: 1 },
      { type: "AttemptSucceeded", stageInstanceId: "validation", attempt: 1, envelope: okEnvelope("ok") },
    );
    expect(decide(pipeline, events)).toEqual([
      { type: "ScheduleStage", stageInstanceId: "synthesize", attempt: 1 },
    ]);
  });

  it("keeps scheduling after a failure only when a live stage takes failed on its edge", async () => {
    // src/runtime/cloneSchedule.ts failureIsAccepted; tests/runtime.genericFanIn.schedule.test.ts 'keeps synthesize pending after an accepted parent failure'
    const base = await loadEnginePipeline("parallel-track-fanout");
    const accepting: EnginePipeline = { dag: structuredClone(base.dag) };
    const reportA = accepting.dag.nodes.find((n) => n.id === "report-a")!;
    reportA.needsEdges = [{ id: "improve-a", on: ["succeeded", "failed"] }];
    seq = 0;
    const log2 = (dag: EnginePipeline["dag"]) =>
      log(
        { type: "RunStarted", pipelineId: "p", revision: null, dag },
        { type: "StageScheduled", stageInstanceId: "recon", attempt: 1 },
        { type: "AttemptStarted", stageInstanceId: "recon", attempt: 1 },
        { type: "AttemptSucceeded", stageInstanceId: "recon", attempt: 1, envelope: okEnvelope("ok") },
        ...["improve-a", "improve-b", "improve-c"].flatMap((id): RunEvent[] => [
          { type: "StageScheduled", stageInstanceId: id, attempt: 1 },
          { type: "AttemptStarted", stageInstanceId: id, attempt: 1 },
        ]),
        { type: "AttemptFailed", stageInstanceId: "improve-a", attempt: 1, reason: "boom" },
        { type: "AttemptSucceeded", stageInstanceId: "improve-b", attempt: 1, envelope: okEnvelope("ok") },
        { type: "AttemptSucceeded", stageInstanceId: "improve-c", attempt: 1, envelope: okEnvelope("ok") },
      );

    expect(decide(accepting, log2(accepting.dag))).toEqual([
      { type: "ScheduleStage", stageInstanceId: "report-b", attempt: 1 },
      { type: "ScheduleStage", stageInstanceId: "report-c", attempt: 1 },
    ]);
    seq = 0;
    expect(decide(base, log2(base.dag))).toEqual([
      { type: "SkipStage", stageInstanceId: "report-a", reason: "upstream_failed", causeStageInstanceId: "improve-a" },
    ]);
  });

  const rootThenFail = (pipeline: EnginePipeline, failed: string, ok: string[] = []): StoredRunEvent[] => {
    seq = 0;
    return log(
      { type: "RunStarted", pipelineId: "p", revision: null, dag: pipeline.dag },
      ...[...ok, failed].flatMap((id): RunEvent[] => [
        { type: "StageScheduled", stageInstanceId: id, attempt: 1 },
        { type: "AttemptStarted", stageInstanceId: id, attempt: 1 },
        id === failed
          ? { type: "AttemptFailed", stageInstanceId: id, attempt: 1, reason: "boom" }
          : { type: "AttemptSucceeded", stageInstanceId: id, attempt: 1, envelope: okEnvelope("ok") },
      ]),
    );
  };
  const skip = (id: string, cause: string): Command => ({
    type: "SkipStage",
    stageInstanceId: id,
    reason: "upstream_failed",
    causeStageInstanceId: cause,
  });

  it("skips every later stage of a linear chain, caused by the failed root", async () => {
    const pipeline = await loadEnginePipeline("linear-explicit");
    const events = rootThenFail(pipeline, "clarify");
    const frozen = deepFreeze(structuredClone(events));
    expect(decide(pipeline, frozen)).toEqual([skip("design-doc", "clarify"), skip("implementation-plan", "clarify")]);
    expect(decide(pipeline, frozen)).toEqual(decide(pipeline, events));
  });

  it("skips only the descendants of a failed fork branch", async () => {
    const pipeline = await loadEnginePipeline("parallel-track-fanout");
    const events = rootThenFail(pipeline, "improve-a", ["recon"]);
    expect(decide(pipeline, events)).toEqual([skip("report-a", "improve-a")]);
  });

  it("skips a join and its descendants once its failed parent leaves nothing to run", async () => {
    const pipeline = await loadEnginePipeline("two-sequential-forks-join");
    const failed = rootThenFail(pipeline, "branch-b", ["clarify"]);
    expect(decide(pipeline, failed)).toEqual([skip("path-a", "branch-b"), skip("path-b", "branch-b")]);
    seq = failed.length;
    const next = [
      ...failed,
      ...log(
        { type: "StageSkipped", stageInstanceId: "path-a", reason: "upstream_failed", causeStageInstanceId: "branch-b" },
        { type: "StageSkipped", stageInstanceId: "path-b", reason: "upstream_failed", causeStageInstanceId: "branch-b" },
      ),
    ];
    expect(decide(pipeline, next).every((c) => c.type !== "ScheduleStage")).toBe(true);
  });

  it("does not skip a join that accepts the failure", async () => {
    const pipeline = await loadEnginePipeline("diamond-fan-in-accepted");
    const events = rootThenFail(pipeline, "clarify");
    const commands = decide(pipeline, events);
    expect(commands).not.toContainEqual(skip("synthesize", "clarify"));
    const accepted = rootThenFail(pipeline, "research", ["clarify"]);
    expect(decide(pipeline, accepted).filter((c) => c.type === "SkipStage")).toEqual([]);
  });

  it("returns the same ready stage again until a StageScheduled event exists", async () => {
    const pipeline: EnginePipeline = await loadEnginePipeline("parallel-five-fork");
    const done = await runScenario({ pipeline });
    const afterClarify = done.events.slice(0, 4);
    const first = decide(pipeline, afterClarify);
    expect(first).toHaveLength(5);
    expect(decide(pipeline, afterClarify)).toEqual(first);
  });
});
