import { describe, expect, it } from "vitest";
import { decide, effectiveDag, foldRunState, type Command, type EnginePipeline } from "../src/engine/decide.js";
import type { RunEvent, StoredRunEvent } from "../src/engine/events.js";
import type { StageEnvelope } from "../src/types/envelope.js";
import { cloneItems } from "./dualEngine/scenarios.js";
import { deepFreeze, loadEnginePipeline, okEnvelope } from "./helpers/engineHarness.js";

const AT = "2026-01-01T00:00:00.000Z";

function logOf(pipeline: EnginePipeline, ...events: RunEvent[]): StoredRunEvent[] {
  const all: RunEvent[] = [{ type: "RunStarted", pipelineId: "fixture", revision: null, dag: pipeline.dag }, ...events];
  return all.map((event, index) => ({ runId: "run-1", seq: index + 1, at: AT, v: 1, event }));
}

const emitted = (count: number, field = "items"): StageEnvelope => ({
  ...okEnvelope("emit"),
  payload: { [field]: cloneItems(count) },
});

function ran(stage: string, attempt: number, envelope: StageEnvelope): RunEvent[] {
  return [
    { type: "StageScheduled", stageInstanceId: stage, attempt },
    { type: "AttemptStarted", stageInstanceId: stage, attempt },
    { type: "AttemptSucceeded", stageInstanceId: stage, attempt, envelope },
  ];
}

function started(stage: string, attempt = 1): RunEvent[] {
  return [
    { type: "StageScheduled", stageInstanceId: stage, attempt },
    { type: "AttemptStarted", stageInstanceId: stage, attempt },
  ];
}

const failed = (stage: string, attempt = 1): RunEvent => ({
  type: "AttemptFailed",
  stageInstanceId: stage,
  attempt,
  reason: "scripted failure",
});

const minted = (ids: string[], emitterAttempt = 1): RunEvent => ({
  type: "InstancesMinted",
  emitterId: "emit-items",
  emitterAttempt,
  catalogChildId: "handle-item",
  instanceIds: ids,
});

const FIRST = ["handle-item~1", "handle-item~2", "handle-item~3"];
const SECOND = ["handle-item~4", "handle-item~5", "handle-item~6"];

const scheduled = (commands: Command[]): string[] =>
  commands.flatMap((c) => (c.type === "ScheduleStage" ? [c.stageInstanceId] : []));

describe("effectiveDag", () => {
  it("is the pipeline's DAG until something is minted", async () => {
    const pipeline = await loadEnginePipeline("clone-chain-parallel");
    expect(effectiveDag(pipeline, logOf(pipeline, ...ran("emit-items", 1, emitted(3))))).toBe(pipeline.dag);
  });

  it("replaces the catalog child with its instances and wires them to the emitter", async () => {
    const pipeline = deepFreeze(await loadEnginePipeline("clone-chain-parallel"));
    const dag = effectiveDag(pipeline, logOf(pipeline, ...ran("emit-items", 1, emitted(3)), minted(FIRST)));
    expect(dag.nodes.map((n) => n.id)).toEqual(["emit-items", ...FIRST, "gather"]);
    expect(dag.childrenOf["emit-items"]).toEqual(FIRST);
    for (const id of FIRST) {
      const node = dag.nodes.find((n) => n.id === id)!;
      expect(node).toMatchObject({ definition_id: "handle-item", needs: "emit-items" });
    }
    expect(pipeline.dag.nodes.map((n) => n.id)).toEqual(["emit-items", "handle-item", "gather"]);
  });

  it("keeps the first cohort when a second one is minted, with the next free suffixes", async () => {
    const pipeline = await loadEnginePipeline("clone-chain-parallel");
    const dag = effectiveDag(
      pipeline,
      logOf(pipeline, ...ran("emit-items", 1, emitted(3)), minted(FIRST), ...ran("emit-items", 2, emitted(3)), minted(SECOND, 2)),
    );
    expect(dag.nodes.map((n) => n.id)).toEqual(["emit-items", ...FIRST, ...SECOND, "gather"]);
    expect(dag.nodes.map((n) => n.stageIndex)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  });

  it("is what the fold sees: instances get the cohort and its generation id", async () => {
    const pipeline = await loadEnginePipeline("clone-chain-parallel");
    const folded = foldRunState(logOf(pipeline, ...ran("emit-items", 1, emitted(3)), minted(FIRST)));
    expect(folded.cohorts).toEqual([
      { emitterId: "emit-items", emitterAttempt: 1, catalogChildId: "handle-item", instanceIds: FIRST, generationId: "emit-items:1" },
    ]);
  });
});

describe("decide: minting", () => {
  it("mints once per emitter attempt, and the same log gives the same command", async () => {
    const pipeline = deepFreeze(await loadEnginePipeline("clone-chain-parallel"));
    const events = deepFreeze(logOf(pipeline, ...ran("emit-items", 1, emitted(3))));
    const expected: Command[] = [
      { type: "MintInstances", emitterId: "emit-items", emitterAttempt: 1, catalogChildId: "handle-item", instanceIds: FIRST },
    ];
    expect(decide(pipeline, events)).toEqual(expected);
    expect(decide(pipeline, events)).toEqual(expected);
    const after = logOf(pipeline, ...ran("emit-items", 1, emitted(3)), minted(FIRST));
    expect(decide(pipeline, after).filter((c) => c.type === "MintInstances")).toEqual([]);
    expect(scheduled(decide(pipeline, after))).toEqual(FIRST);
  });

  it("does not schedule the catalog child before the mint, and mints nothing for a failed emitter", async () => {
    const pipeline = await loadEnginePipeline("clone-chain-parallel");
    const succeeded = decide(pipeline, logOf(pipeline, ...ran("emit-items", 1, emitted(3))));
    expect(scheduled(succeeded)).toEqual([]);
    const failedEmitter = decide(pipeline, logOf(pipeline, ...started("emit-items"), failed("emit-items")));
    expect(failedEmitter.map((c) => c.type)).toEqual(["SkipStage", "SkipStage"]);
  });

  it.each([
    ["an empty array", emitted(0)],
    ["no array", okEnvelope("emit")],
  ])("rejects an emitter that sent %s with CLONE_MINT_FAILED", async (_label, envelope) => {
    const pipeline = await loadEnginePipeline("clone-chain-parallel");
    const events = logOf(pipeline, ...ran("emit-items", 1, envelope));
    expect(decide(pipeline, events)).toEqual([
      {
        type: "RejectAfterSuccess",
        stageInstanceId: "emit-items",
        attempt: 1,
        code: "CLONE_MINT_FAILED",
        reason: 'Clone Array "items" must contain at least one item',
      },
    ]);
    const rejected = logOf(pipeline, ...ran("emit-items", 1, envelope), {
      type: "AttemptRejectedAfterSuccess",
      stageInstanceId: "emit-items",
      attempt: 1,
      code: "CLONE_MINT_FAILED",
      reason: "r",
    });
    expect(foldRunState(rejected).instances.get("emit-items")).toMatchObject({
      state: "failed",
      failure: { code: "CLONE_MINT_FAILED" },
    });
    expect(decide(pipeline, rejected).map((c) => c.type)).toEqual(["SkipStage", "SkipStage"]);
  });
});

describe("decide: parallel instances", () => {
  it("starts every instance, and a failed one does not halt the instances still waiting for a slot", async () => {
    const pipeline = await loadEnginePipeline("clone-chain-parallel");
    const base = [...ran("emit-items", 1, emitted(3)), minted(FIRST)];
    expect(scheduled(decide(pipeline, logOf(pipeline, ...base)))).toEqual(FIRST);
    const events = logOf(pipeline, ...base, ...started("handle-item~1"), ...started("handle-item~2"), failed("handle-item~2"));
    expect(decide(pipeline, events)).toEqual([{ type: "ScheduleStage", stageInstanceId: "handle-item~3", attempt: 1 }]);
  });

  it("leaves the Join unstarted after a failure, and fails the run once the siblings settle", async () => {
    const pipeline = await loadEnginePipeline("clone-chain-parallel");
    const base = [...ran("emit-items", 1, emitted(3)), minted(FIRST)];
    const running = logOf(
      pipeline,
      ...base,
      ...started("handle-item~1"),
      ...started("handle-item~2"),
      ...started("handle-item~3"),
      failed("handle-item~2"),
    );
    expect(decide(pipeline, running)).toEqual([]);
    const settled = logOf(
      pipeline,
      ...base,
      ...ran("handle-item~1", 1, okEnvelope("a")),
      ...started("handle-item~2"),
      failed("handle-item~2"),
      ...ran("handle-item~3", 1, okEnvelope("c")),
    );
    expect(decide(pipeline, settled)).toEqual([{ type: "FinishRun", status: "failed" }]);
  });

  it("runs the Join once every instance succeeded", async () => {
    const pipeline = await loadEnginePipeline("clone-chain-parallel");
    const events = logOf(
      pipeline,
      ...ran("emit-items", 1, emitted(3)),
      minted(FIRST),
      ...FIRST.flatMap((id) => ran(id, 1, okEnvelope(id))),
    );
    expect(decide(pipeline, events)).toEqual([{ type: "ScheduleStage", stageInstanceId: "gather", attempt: 1 }]);
  });
});

describe("decide: sequential instances", () => {
  const base = [...ran("emit-items", 1, emitted(3)), minted(FIRST)];

  it("starts the instances one at a time in array order", async () => {
    const pipeline = await loadEnginePipeline("clone-chain-sequential");
    expect(scheduled(decide(pipeline, logOf(pipeline, ...base)))).toEqual(["handle-item~1"]);
    const afterFirst = logOf(pipeline, ...base, ...ran("handle-item~1", 1, okEnvelope("a")));
    expect(scheduled(decide(pipeline, afterFirst))).toEqual(["handle-item~2"]);
  });

  it("skips the later instances after a failure without halting, and the retry starts them again", async () => {
    const pipeline = await loadEnginePipeline("clone-chain-sequential");
    const afterFailure = [...base, ...ran("handle-item~1", 1, okEnvelope("a")), ...started("handle-item~2"), failed("handle-item~2")];
    expect(decide(pipeline, logOf(pipeline, ...afterFailure))).toEqual([
      { type: "SkipStage", stageInstanceId: "handle-item~3", reason: "upstream_failed", causeStageInstanceId: "handle-item~2" },
    ]);
    const skipped: RunEvent = {
      type: "StageSkipped",
      stageInstanceId: "handle-item~3",
      reason: "upstream_failed",
      causeStageInstanceId: "handle-item~2",
    };
    expect(decide(pipeline, logOf(pipeline, ...afterFailure, skipped))).toEqual([{ type: "FinishRun", status: "failed" }]);
    const retried = logOf(pipeline, ...afterFailure, skipped, {
      type: "RetryRequested",
      stageInstanceId: "handle-item~2",
      requestedBy: "operator",
    });
    expect(foldRunState(retried).instances.get("handle-item~3")?.state).toBe("pending");
    expect(decide(pipeline, retried)).toEqual([{ type: "ScheduleStage", stageInstanceId: "handle-item~2", attempt: 2 }]);
    const secondTry = [
      ...afterFailure,
      skipped,
      { type: "RetryRequested", stageInstanceId: "handle-item~2", requestedBy: "operator" } as const,
      ...ran("handle-item~2", 2, okEnvelope("b")),
    ];
    expect(scheduled(decide(pipeline, logOf(pipeline, ...secondTry)))).toEqual(["handle-item~3"]);
  });
});

describe("decide: a second cohort after a loop replay", () => {
  const sendBack: StageEnvelope = { ...okEnvelope("send-back"), feedback_loop: { action: "send_back", target: "prepare" } };
  const firstPass = (): RunEvent[] => [
    ...ran("prepare", 1, okEnvelope("prepare")),
    ...ran("emit-items", 1, emitted(3)),
    minted(FIRST),
    ...FIRST.flatMap((id) => ran(id, 1, okEnvelope(id))),
    ...ran("gather", 1, sendBack),
    {
      type: "LoopSendBackAccepted",
      sourceId: "gather",
      sourceAttempt: 1,
      targetId: "prepare",
      loopId: "loop:gather",
      replayId: "loop:gather:1",
      replayNumber: 1,
    },
  ];

  it("keeps the Join back until the emitter has minted the new cohort", async () => {
    const pipeline = await loadEnginePipeline("clone-chain-loop-from-join");
    const replaying = logOf(pipeline, ...firstPass(), ...ran("prepare", 2, okEnvelope("prepare")));
    expect(scheduled(decide(pipeline, replaying))).toEqual(["emit-items"]);
    const emitterDone = logOf(pipeline, ...firstPass(), ...ran("prepare", 2, okEnvelope("prepare")), ...ran("emit-items", 2, emitted(3)));
    expect(decide(pipeline, emitterDone).map((c) => c.type)).toEqual(["MintInstances"]);
  });

  it("mints ~4..~6, supersedes the old instances that did not succeed, and hands the Join the new cohort", async () => {
    const pipeline = await loadEnginePipeline("clone-chain-loop-from-join");
    const events = [
      ...ran("prepare", 1, okEnvelope("prepare")),
      ...ran("emit-items", 1, emitted(3)),
      minted(FIRST),
      ...ran("handle-item~1", 1, okEnvelope("a")),
      ...ran("handle-item~2", 1, okEnvelope("b")),
      ...ran("gather", 1, { ...okEnvelope("send-back"), feedback_loop: { action: "send_back" as const, target: "prepare" } }),
      {
        type: "LoopSendBackAccepted" as const,
        sourceId: "gather",
        sourceAttempt: 1,
        targetId: "prepare",
        loopId: "loop:gather",
        replayId: "loop:gather:1",
        replayNumber: 1,
      },
      ...ran("prepare", 2, okEnvelope("prepare")),
      ...ran("emit-items", 2, emitted(3)),
    ];
    expect(decide(pipeline, logOf(pipeline, ...events))).toEqual([
      { type: "MintInstances", emitterId: "emit-items", emitterAttempt: 2, catalogChildId: "handle-item", instanceIds: SECOND },
      { type: "SkipStage", stageInstanceId: "handle-item~3", reason: "superseded" },
    ]);

    const withSecond = [
      ...events,
      minted(SECOND, 2),
      { type: "StageSkipped" as const, stageInstanceId: "handle-item~3", reason: "superseded" as const },
    ];
    expect(scheduled(decide(pipeline, logOf(pipeline, ...withSecond)))).toEqual(SECOND);
    const joinReady = logOf(pipeline, ...withSecond, ...SECOND.flatMap((id) => ran(id, 1, okEnvelope(id))));
    const [command] = decide(pipeline, joinReady);
    expect(command).toMatchObject({ type: "ScheduleStage", stageInstanceId: "gather", attempt: 2 });
    expect(command?.type === "ScheduleStage" ? command.carry?.feedback : undefined).toMatchObject({
      replay_number: 1,
      active_fork_generation_id: "emit-items:2",
      active_fork_clone_stage_ids: SECOND,
    });
  });

  it("waits on the new cohort: a new instance that failed keeps the Join from running", async () => {
    const pipeline = await loadEnginePipeline("clone-chain-loop-from-join");
    const events = logOf(
      pipeline,
      ...firstPass(),
      ...ran("prepare", 2, okEnvelope("prepare")),
      ...ran("emit-items", 2, emitted(3)),
      minted(SECOND, 2),
      ...ran("handle-item~4", 1, okEnvelope("d")),
      ...started("handle-item~5"),
      failed("handle-item~5"),
      ...ran("handle-item~6", 1, okEnvelope("f")),
    );
    expect(decide(pipeline, events).map((c) => (c.type === "ScheduleStage" ? c.stageInstanceId : c.type))).toEqual(["FinishRun"]);
  });
});
