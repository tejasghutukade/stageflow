import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { decide, foldRunState, type AttemptCarry, type EnginePipeline } from "../src/engine/decide.js";
import { postSourceStageIds } from "../src/runtime/feedbackLoopRoute.js";
import { runEngine, type StageExecutorPort } from "../src/engine/engineLoop.js";
import { EngineError } from "../src/engine/errors.js";
import { openGates } from "../src/engine/gates.js";
import type { StoredRunEvent } from "../src/engine/events.js";
import { decideFeedbackLoop } from "../src/engine/operatorActions.js";
import { unsupportedEngineFeatures } from "../src/engine/support.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import { SqliteRunStore } from "../src/runstore/sqlite/SqliteRunStore.js";
import type { StageEnvelope } from "../src/types/envelope.js";
import { newEngineLog } from "./dualEngine/runners.js";
import { feedbackLoopScenarios } from "./dualEngine/scenarios.js";
import {
  deepFreeze,
  fixedClock,
  loadEnginePipeline,
  newRunStore,
  okEnvelope,
} from "./helpers/engineHarness.js";

const sendBack: StageEnvelope = {
  ...okEnvelope("send-back"),
  feedback_loop: { action: "send_back", target: "implement" },
};
const proceed: StageEnvelope = { ...okEnvelope("continue"), feedback_loop: { action: "continue" } };

/** `review` answers from its list, one entry per attempt; every other stage succeeds. */
function loopExecutor(review: StageEnvelope[]): StageExecutorPort & {
  calls: Array<{ stage: string; attempt: number; carry: AttemptCarry | undefined }>;
} {
  const calls: Array<{ stage: string; attempt: number; carry: AttemptCarry | undefined }> = [];
  return {
    calls,
    async runAttempt({ stageInstanceId, attempt, carry }) {
      calls.push({ stage: stageInstanceId, attempt, carry });
      const envelope = stageInstanceId === "review" ? (review[attempt - 1] ?? proceed) : okEnvelope(stageInstanceId);
      return { status: "succeeded", envelope };
    },
    async resumeAttempt() {
      throw new Error("no resume expected");
    },
  };
}

function engineInput(pipeline: EnginePipeline, store: ReturnType<typeof newRunStore>["store"], executor: StageExecutorPort, start?: string) {
  return {
    owner: LOCAL_OWNER,
    runId: "run-1",
    pipeline,
    pipelineId: "fixture",
    revision: null,
    store,
    executor,
    clock: fixedClock(start),
    maxActiveStages: 4,
    signal: new AbortController().signal,
  };
}

describe("runEngine: feedback loops", () => {
  it("replays the route with the feedback carry, then continues to submit", async () => {
    const pipeline = await loadEnginePipeline("feedback-loop");
    const { store } = newRunStore();
    const executor = loopExecutor([sendBack, proceed]);
    expect(await runEngine(engineInput(pipeline, store, executor))).toEqual({ status: "succeeded" });
    expect(executor.calls.map((c) => `${c.stage}#${c.attempt}`)).toEqual([
      "plan#1",
      "implement#1",
      "review#1",
      "implement#2",
      "review#2",
      "submit#1",
    ]);
    expect(executor.calls.find((c) => c.stage === "implement" && c.attempt === 1)?.carry).toBeUndefined();
    for (const call of executor.calls.filter((c) => c.attempt === 2)) {
      expect(call.carry?.sessionMode, call.stage).toBe("feedback_resume");
      expect(call.carry?.feedback?.replay_number).toBe(1);
      expect(call.carry?.feedback?.feedback_envelope).toEqual(sendBack);
    }
    expect(executor.calls.find((c) => c.stage === "submit")?.carry).toBeUndefined();
    const events = await store.read(LOCAL_OWNER, "run-1");
    expect(events.map((e) => e.event.type).filter((t) => t.startsWith("Loop"))).toEqual([
      "LoopSendBackAccepted",
      "LoopContinued",
    ]);
  });

  it("fails the run with the max_replays reason under require_continue", async () => {
    const pipeline = await loadEnginePipeline("feedback-loop");
    const { store } = newRunStore();
    const executor = loopExecutor([sendBack, sendBack, sendBack]);
    expect(await runEngine(engineInput(pipeline, store, executor))).toEqual({ status: "failed" });
    expect(executor.calls.some((c) => c.stage === "submit")).toBe(false);
    const events = await store.read(LOCAL_OWNER, "run-1");
    const rejected = events.find((e) => e.event.type === "AttemptRejectedAfterSuccess")?.event;
    expect(rejected).toMatchObject({
      code: "FEEDBACK_MAX_REPLAYS",
      reason: "feedback loop exceeded max_replays (2); require_continue",
    });
  });

  it("returns waiting when a loop parks, without opening a gate", async () => {
    const pipeline = await loadEnginePipeline("feedback-loop-wait-human");
    const { store } = newRunStore();
    const executor = loopExecutor([sendBack, sendBack]);
    expect(await runEngine(engineInput(pipeline, store, executor))).toEqual({ status: "waiting" });
    const events = await store.read(LOCAL_OWNER, "run-1");
    expect(events.at(-1)?.event.type).toBe("FeedbackLoopParked");
    expect(events.some((e) => e.event.type === "RunFinished")).toBe(false);
    expect(openGates(events)).toEqual([]);
    expect(foldRunState(events).instances.get("review")?.state).toBe("feedback_pending");
  });

  it("a stage that runs only after a held send-back is not scheduled while it parks", async () => {
    const pipeline = await loadEnginePipeline("route-loop-wait-human");
    const { store } = newRunStore();
    const executor = loopExecutor([sendBack, sendBack]);
    await runEngine(engineInput(pipeline, store, executor));
    expect(executor.calls.some((c) => c.stage === "submit")).toBe(false);
  });
});

describe("runEngine: restart during a replay", () => {
  it("relaunches an attempt that never recorded an outcome with its feedback carry", async () => {
    const pipeline = await loadEnginePipeline("feedback-loop");
    const { store } = newRunStore();
    const at = "2026-01-01T00:00:00.000Z";
    const stage = (stageInstanceId: string, attempt: number) =>
      [
        { type: "StageScheduled" as const, stageInstanceId, attempt },
        { type: "AttemptStarted" as const, stageInstanceId, attempt },
      ];
    const done = (stageInstanceId: string, attempt: number, envelope: StageEnvelope) => [
      ...stage(stageInstanceId, attempt),
      { type: "AttemptSucceeded" as const, stageInstanceId, attempt, envelope },
    ];
    await store.append(
      LOCAL_OWNER,
      "run-1",
      0,
      [
        { type: "RunStarted" as const, pipelineId: "fixture", revision: null, dag: pipeline.dag },
        ...done("plan", 1, okEnvelope("plan")),
        ...done("implement", 1, okEnvelope("implement")),
        ...done("review", 1, sendBack),
        {
          type: "LoopSendBackAccepted" as const,
          sourceId: "review",
          sourceAttempt: 1,
          targetId: "implement",
          loopId: "loop:review",
          replayId: "loop:review:1",
          replayNumber: 1,
        },
        ...stage("implement", 2),
      ].map((event) => ({ at, event })),
    );
    const executor = loopExecutor([sendBack, proceed]);
    expect(await runEngine(engineInput(pipeline, store, executor))).toEqual({ status: "succeeded" });
    const relaunched = executor.calls[0];
    expect(`${relaunched?.stage}#${relaunched?.attempt}`).toBe("implement#2");
    expect(relaunched?.carry?.sessionMode).toBe("feedback_resume");
    expect(relaunched?.carry?.feedback).toMatchObject({ replay_number: 1, replay_id: "loop:review:1" });
  });
});

describe("decideFeedbackLoop", () => {
  async function parked() {
    const pipeline = await loadEnginePipeline("feedback-loop-wait-human");
    const { store } = newRunStore();
    const executor = loopExecutor([sendBack, sendBack, proceed]);
    await runEngine(engineInput(pipeline, store, executor));
    return { pipeline, store, executor };
  }
  const decideInput = (store: ReturnType<typeof newRunStore>["store"], sourceStageId = "review") => ({
    store,
    owner: LOCAL_OWNER,
    runId: "run-1",
    sourceStageId,
    at: "2026-02-01T00:00:00.000Z",
  });

  it("extend accepts the deferred send-back and the run finishes", async () => {
    const { pipeline, store, executor } = await parked();
    await decideFeedbackLoop({ ...decideInput(store), decision: "extend", reason: "one more" });
    expect(await runEngine(engineInput(pipeline, store, executor, "2026-02-01T00:01:00.000Z"))).toEqual({
      status: "succeeded",
    });
    const events = await store.read(LOCAL_OWNER, "run-1");
    expect(events.find((e) => e.event.type === "FeedbackLoopDecided")?.event).toEqual({
      type: "FeedbackLoopDecided",
      sourceId: "review",
      loopId: "loop:review",
      decision: "extend",
      reason: "one more",
    });
    expect(
      events.filter((e) => e.event.type === "LoopSendBackAccepted").map((e) => (e.event as { replayNumber: number }).replayNumber),
    ).toEqual([1, 2]);
    expect(executor.calls.filter((c) => c.stage === "review")).toHaveLength(3);
  });

  it("continue releases the stages after the source without another replay", async () => {
    const { pipeline, store, executor } = await parked();
    await decideFeedbackLoop({ ...decideInput(store), decision: "continue" });
    expect(await runEngine(engineInput(pipeline, store, executor, "2026-02-01T00:01:00.000Z"))).toEqual({
      status: "succeeded",
    });
    const events = await store.read(LOCAL_OWNER, "run-1");
    expect(events.map((e) => e.event.type).filter((t) => t.startsWith("Loop") || t.startsWith("Feedback"))).toEqual([
      "LoopSendBackAccepted",
      "FeedbackLoopParked",
      "FeedbackLoopDecided",
      "LoopContinued",
    ]);
    expect(events.find((e) => e.event.type === "LoopContinued")?.event).toMatchObject({ by: "operator", sourceAttempt: 2 });
    expect(executor.calls.filter((c) => c.stage === "review")).toHaveLength(2);
    expect(executor.calls.filter((c) => c.stage === "submit")).toHaveLength(1);
  });

  it("abandon fails the source and the run", async () => {
    const { pipeline, store, executor } = await parked();
    await decideFeedbackLoop({ ...decideInput(store), decision: "abandon", reason: "operator abandoned loop" });
    expect(await runEngine(engineInput(pipeline, store, executor, "2026-02-01T00:01:00.000Z"))).toEqual({
      status: "failed",
    });
    const review = foldRunState(await store.read(LOCAL_OWNER, "run-1")).instances.get("review");
    expect(review?.state).toBe("failed");
    expect(review?.failure?.reason).toBe("operator abandoned loop");
    expect(executor.calls.some((c) => c.stage === "submit")).toBe(false);
  });

  it("rejects a stage that is not parked", async () => {
    const { store } = await parked();
    for (const stage of ["implement", "submit", "missing"]) {
      const error = await decideFeedbackLoop({ ...decideInput(store, stage), decision: "extend" }).catch((e: unknown) => e);
      expect(error, stage).toBeInstanceOf(EngineError);
      expect((error as EngineError).code).toBe("ENGINE_FEEDBACK_NOT_PENDING");
    }
  });

  it("rejects a second decision for the same park", async () => {
    const { store } = await parked();
    await decideFeedbackLoop({ ...decideInput(store), decision: "continue" });
    const error = await decideFeedbackLoop({ ...decideInput(store), decision: "extend" }).catch((e: unknown) => e);
    expect((error as EngineError).code).toBe("ENGINE_FEEDBACK_NOT_PENDING");
  });

  it("rejects a decision for a finished run", async () => {
    const pipeline = await loadEnginePipeline("feedback-loop-wait-human");
    const { store } = newRunStore();
    await runEngine(engineInput(pipeline, store, loopExecutor([proceed])));
    const error = await decideFeedbackLoop({ ...decideInput(store), decision: "extend" }).catch((e: unknown) => e);
    expect((error as EngineError).code).toBe("ENGINE_RUN_FINISHED");
  });

  it("retries once when the append loses a race, after checking the stage is still parked", async () => {
    const { store } = await parked();
    const racing = {
      ...store,
      read: store.read.bind(store),
      lastSeq: store.lastSeq.bind(store),
      append: async (...args: Parameters<typeof store.append>) => {
        racing.append = store.append.bind(store);
        await store.append(args[0], args[1], args[2], [
          { at: "2026-02-01T00:00:00.000Z", event: { type: "FeedbackLoopDecided", sourceId: "review", loopId: "loop:review", decision: "continue" } },
        ]);
        return store.append(...args);
      },
    };
    const error = await decideFeedbackLoop({
      ...decideInput(racing as unknown as typeof store),
      decision: "extend",
    }).catch((e: unknown) => e);
    expect((error as EngineError).code).toBe("ENGINE_FEEDBACK_NOT_PENDING");
  });
});

describe("a parked loop survives a restart", () => {
  it("decides extend on a reopened SQLite store and a new runEngine finishes the run", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-loop-"));
    try {
      const pipeline = await loadEnginePipeline("feedback-loop-wait-human");
      const first = new SqliteRunStore(root);
      await first.createRun({
        owner: LOCAL_OWNER,
        runId: "run-1",
        pipelineId: "feedback-loop-wait-human",
        taskYaml: "id: sample\ngoal: g\n",
        catalogRevision: null,
      });
      const parkedRun = await runEngine({
        ...engineInput(pipeline, first.runEvents, loopExecutor([sendBack, sendBack])),
        pipelineId: "feedback-loop-wait-human",
      });
      expect(parkedRun).toEqual({ status: "waiting" });
      await first.close();

      const second = new SqliteRunStore(root);
      await decideFeedbackLoop({
        store: second.runEvents,
        owner: LOCAL_OWNER,
        runId: "run-1",
        sourceStageId: "review",
        decision: "extend",
        at: "2026-02-01T00:00:00.000Z",
      });
      const executor = loopExecutor([sendBack, sendBack, proceed]);
      const outcome = await runEngine({
        ...engineInput(pipeline, second.runEvents, executor, "2026-02-01T00:01:00.000Z"),
        pipelineId: "feedback-loop-wait-human",
      });
      expect(outcome).toEqual({ status: "succeeded" });
      const events = await second.runEvents.read(LOCAL_OWNER, "run-1");
      expect(events.at(-1)?.event).toEqual({ type: "RunFinished", status: "succeeded" });
      expect(executor.calls.map((c) => `${c.stage}#${c.attempt}`)).toEqual([
        "implement#3",
        "review#3",
        "submit#1",
      ]);
      expect(executor.calls[0]?.carry?.feedback).toMatchObject({ replay_number: 2, max_replays: 2, is_final_replay: true });
      await second.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

/**
 * Every prefix of the log: decide is deterministic and leaves its inputs alone, and its commands
 * keep the loop rules: a held stage is never scheduled or skipped, an accepted attempt is never
 * accepted again, and a replayed stage's carry names the replay the log last accepted.
 */
function assertLoopInvariants(pipeline: EnginePipeline, events: readonly StoredRunEvent[]): void {
  const frozen = deepFreeze(structuredClone(events));
  deepFreeze(pipeline);
  for (let n = 0; n <= frozen.length; n += 1) {
    const prefix = frozen.slice(0, n);
    const commands = decide(pipeline, prefix);
    expect(commands, `prefix ${n}`).toEqual(decide(pipeline, prefix));
    const folded = foldRunState(prefix);
    let lastReplayId: string | undefined;
    for (const { event } of prefix) if (event.type === "LoopSendBackAccepted") lastReplayId = event.replayId;
    for (const node of pipeline.dag.nodes) {
      const loop = folded.loops.get(node.id);
      if (node.feedback_loop === undefined || loop === undefined) continue;
      const source = folded.instances.get(node.id);
      if (loop.active && source?.state !== "failed") {
        const held = new Set(postSourceStageIds(pipeline.dag, node.id));
        for (const command of commands) {
          if (command.type === "ScheduleStage" || command.type === "SkipStage") {
            expect(held.has(command.stageInstanceId), `prefix ${n}: ${command.type} ${command.stageInstanceId} while held`).toBe(false);
          }
        }
      }
    }
    for (const command of commands) {
      if (command.type === "AcceptSendBack") {
        expect(folded.loops.get(command.sourceId)?.acceptedAttempts.has(command.sourceAttempt), `prefix ${n}`).not.toBe(true);
      }
      if (command.type === "ScheduleStage" && command.carry?.feedback !== undefined) {
        expect(command.carry.feedback.replay_id, `prefix ${n}`).toBe(lastReplayId);
      }
    }
  }
  expect(frozen).toEqual(events);
}

describe("feedback-loop fixtures", () => {
  const fixtures = [
    "feedback-loop",
    "feedback-loop-wait-human",
    "route-loop-basic",
    "route-loop-new-session",
    "route-loop-wait-human",
    "route-if-all-gated-loop",
  ];

  it("run on the engine, and the clone-chain loops are refused with feedback_loop_clone", async () => {
    for (const fixture of fixtures) {
      expect(unsupportedEngineFeatures(await loadEnginePipeline(fixture)), fixture).toEqual([]);
    }
    expect(unsupportedEngineFeatures(await loadEnginePipeline("clone-chain-loop-from-join"))).toContain(
      "feedback_loop_clone",
    );
    // The other clone-chain-loop fixtures do not load in the harness (validation rejects them), so they never reach the engine.
  });

  it("keeps the loop rules on every prefix of each feedback-loop harness scenario", async () => {
    for (const fixture of fixtures) {
      const pipeline = await loadEnginePipeline(fixture);
      for (const scenario of feedbackLoopScenarios(pipeline)) {
        const { events } = await newEngineLog(pipeline, scenario.script, scenario.maxActiveStages ?? 8, scenario.steps);
        assertLoopInvariants(pipeline, events);
      }
    }
  }, 60_000);

  it("records each session mode the fixture's policy asks for", async () => {
    for (const [fixture, mode] of [
      ["route-loop-new-session", "new_session"],
      ["route-loop-basic", "feedback_resume"],
      ["feedback-loop", "feedback_resume"],
    ] as const) {
      const pipeline = await loadEnginePipeline(fixture);
      const scenario = feedbackLoopScenarios(pipeline).find((s) => s.name.endsWith("send back once, then continue"))!;
      const { sessionModes } = await newEngineLog(pipeline, scenario.script, 8, scenario.steps);
      expect(sessionModes, fixture).toEqual({
        implement: ["none", mode],
        review: ["none", mode],
      });
    }
  });
});
