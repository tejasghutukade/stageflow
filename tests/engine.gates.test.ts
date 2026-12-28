import { describe, expect, it } from "vitest";
import { decide, foldRunState, type EnginePipeline } from "../src/engine/decide.js";
import { EngineError } from "../src/engine/errors.js";
import { RunEventStoreError, type RunEventStore } from "../src/engine/eventStore.js";
import type { RunEvent, StoredRunEvent } from "../src/engine/events.js";
import { answerGate, openGates } from "../src/engine/gates.js";
import { runEngine, type StageExecutorPort } from "../src/engine/engineLoop.js";
import { createMemoryRunEventStore, type MemoryRunEventStore } from "../src/engine/memoryRunEventStore.js";
import { SKIP_GATES_WAIT_REASON } from "../src/hitl/waitSupport.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import { unsupportedEngineFeatures } from "../src/engine/support.js";
import { answerForGate } from "./dualEngine/gatePrompt.js";
import { newEngineLog } from "./dualEngine/runners.js";
import { FIXTURE_SCENARIOS } from "./dualEngine/scenarios.js";
import { scriptHasWait } from "./dualEngine/script.js";
import {
  deepFreeze,
  fixedClock,
  loadEnginePipeline,
  newRunStore,
  okEnvelope,
} from "./helpers/engineHarness.js";

const at = "2026-01-01T00:00:00.000Z";

function stored(seq: number, event: RunEvent): StoredRunEvent {
  return { runId: "run-1", seq, at, v: 1, event };
}

function assertPure(pipeline: EnginePipeline, events: readonly StoredRunEvent[]): void {
  const frozen = deepFreeze(structuredClone(events));
  deepFreeze(pipeline);
  for (let n = 0; n <= frozen.length; n += 1) {
    const prefix = frozen.slice(0, n);
    expect(decide(pipeline, prefix)).toEqual(decide(pipeline, prefix));
  }
  expect(frozen).toEqual(events);
}

describe("operator gates are supported", () => {
  it("does not list gate for the hitl fixtures", async () => {
    for (const fixture of [
      "hitl-four-kinds-proving",
      "parallel-hitl-multi-wait",
      "parallel-hitl-fork",
      "plan-review-proving",
    ]) {
      expect(unsupportedEngineFeatures(await loadEnginePipeline(fixture))).toEqual([]);
    }
  });
});

describe("decide gates", () => {
  const stageId = "hitl-four-kinds";

  async function pipeline(): Promise<EnginePipeline> {
    return loadEnginePipeline("hitl-four-kinds-proving");
  }

  it("waits until every gate in the window is answered, then resumes in open order", async () => {
    const dag = await pipeline();
    const started = stored(1, { type: "AttemptStarted", stageInstanceId: stageId, attempt: 1 });
    const first = stored(2, {
      type: "GateOpened",
      stageInstanceId: stageId,
      attempt: 1,
      gateId: "g1",
      kind: "free_text",
      prompt: { n: 1 },
    });
    const firstAnswer = stored(3, { type: "GateAnswered", gateId: "g1", answer: "one" });
    const second = stored(4, {
      type: "GateOpened",
      stageInstanceId: stageId,
      attempt: 1,
      gateId: "g2",
      kind: "confirm",
    });
    const secondAnswer = stored(5, { type: "GateAnswered", gateId: "g2", answer: "two" });

    expect(foldRunState([started, first]).instances.get(stageId)?.state).toBe("waiting");
    expect(decide(dag, [started, first])).toEqual([]);
    expect(openGates([started, first])).toEqual([
      {
        stageInstanceId: stageId,
        attempt: 1,
        gateId: "g1",
        kind: "free_text",
        prompt: { n: 1 },
      },
    ]);

    expect(decide(dag, [started, first, firstAnswer])).toEqual([
      {
        type: "ResumeAttempt",
        stageInstanceId: stageId,
        attempt: 1,
        mode: "answers",
        answers: [{ gateId: "g1", answer: "one" }],
      },
    ]);

    expect(decide(dag, [started, first, firstAnswer, second])).toEqual([]);
    expect(openGates([started, first, firstAnswer, second]).map((gate) => gate.gateId)).toEqual(["g2"]);

    expect(decide(dag, [started, first, firstAnswer, second, secondAnswer])).toEqual([
      {
        type: "ResumeAttempt",
        stageInstanceId: stageId,
        attempt: 1,
        mode: "answers",
        answers: [{ gateId: "g2", answer: "two" }],
      },
    ]);
  });

  it("finishes a cancelled run without resuming a parked attempt", async () => {
    const dag = await pipeline();
    const events = [
      stored(1, { type: "AttemptStarted", stageInstanceId: stageId, attempt: 1 }),
      stored(2, {
        type: "GateOpened",
        stageInstanceId: stageId,
        attempt: 1,
        gateId: "g1",
        kind: "free_text",
      }),
      stored(3, { type: "GateAnswered", gateId: "g1", answer: "one" }),
      stored(4, { type: "RunCancelled" }),
    ];
    expect(decide(dag, events)).toEqual([{ type: "FinishRun", status: "cancelled" }]);
  });
});

describe("runEngine gates", () => {
  it("returns waiting and appends nothing further while a gate is open", async () => {
    const pipeline = await loadEnginePipeline("linear-explicit");
    const [first, second] = pipeline.dag.nodes;
    const { store, runId } = newRunStore();
    const resumes: string[] = [];
    const executor: StageExecutorPort = {
      async runAttempt({ stageInstanceId }) {
        if (stageInstanceId === first!.id) {
          return {
            status: "waiting",
            gates: [{ gateId: "q", kind: "free_text", prompt: { message: "q" } }],
          };
        }
        return { status: "succeeded", envelope: okEnvelope(stageInstanceId) };
      },
      async resumeAttempt({ stageInstanceId }) {
        resumes.push(stageInstanceId);
        return { status: "succeeded", envelope: okEnvelope(stageInstanceId) };
      },
    };
    const outcome = await runEngine({
      owner: LOCAL_OWNER,
      runId,
      pipeline,
      pipelineId: "fixture",
      revision: null,
      store,
      executor,
      clock: fixedClock(),
      maxActiveStages: 4,
      signal: new AbortController().signal,
    });
    expect(outcome).toEqual({ status: "waiting" });
    expect(resumes).toEqual([]);
    const events = await store.read(LOCAL_OWNER, runId);
    expect(events.some((entry) => entry.event.type === "RunFinished")).toBe(false);
    expect(events.some((entry) => entry.event.type === "GateOpened")).toBe(true);
    expect(events.some((entry) => entry.event.type === "StageScheduled" && entry.event.stageInstanceId === second!.id)).toBe(
      false,
    );
    assertPure(pipeline, events);
  });

  it("keeps other stages running while some wait, and resumes only fully answered attempts", async () => {
    const pipeline = await loadEnginePipeline("parallel-hitl-multi-wait");
    const { store, runId } = newRunStore();
    const resumeAnswers: Array<{ stageInstanceId: string; answers: unknown }> = [];
    const runs: string[] = [];
    const executor: StageExecutorPort = {
      async runAttempt({ stageInstanceId }) {
        runs.push(stageInstanceId);
        if (stageInstanceId === "branch-a" || stageInstanceId === "branch-b") {
          return {
            status: "waiting",
            gates: [{ gateId: stageInstanceId, kind: "free_text", prompt: { stageInstanceId } }],
          };
        }
        return { status: "succeeded", envelope: okEnvelope(stageInstanceId) };
      },
      async resumeAttempt({ stageInstanceId, answers }) {
        resumeAnswers.push({ stageInstanceId, answers });
        return { status: "succeeded", envelope: okEnvelope(stageInstanceId) };
      },
    };
    const input = {
      owner: LOCAL_OWNER,
      runId,
      pipeline,
      pipelineId: "fixture",
      revision: null,
      store,
      executor,
      clock: fixedClock(),
      maxActiveStages: 8,
      signal: new AbortController().signal,
    };
    expect(await runEngine(input)).toEqual({ status: "waiting" });
    const parked = await store.read(LOCAL_OWNER, runId);
    expect(parked.some((entry) => entry.event.type === "RunFinished")).toBe(false);
    expect(
      parked.some(
        (entry) => entry.event.type === "AttemptSucceeded" && entry.event.stageInstanceId === "branch-c",
      ),
    ).toBe(true);
    expect(openGates(parked).map((gate) => gate.gateId).sort()).toEqual(["branch-a", "branch-b"]);

    await answerGate({
      store,
      owner: LOCAL_OWNER,
      runId,
      gateId: "branch-a",
      answer: "a",
      at: "2026-01-01T00:00:30.000Z",
    });
    expect(await runEngine(input)).toEqual({ status: "waiting" });
    expect(resumeAnswers.map((call) => call.stageInstanceId)).toEqual(["branch-a"]);

    await answerGate({
      store,
      owner: LOCAL_OWNER,
      runId,
      gateId: "branch-b",
      answer: "b",
      at: "2026-01-01T00:00:40.000Z",
    });
    expect(await runEngine(input)).toEqual({ status: "succeeded" });
    expect(resumeAnswers).toEqual([
      { stageInstanceId: "branch-a", answers: [{ gateId: "branch-a", answer: "a" }] },
      { stageInstanceId: "branch-b", answers: [{ gateId: "branch-b", answer: "b" }] },
    ]);
    expect(runs.filter((id) => id === "branch-a")).toEqual(["branch-a"]);
    const events = await store.read(LOCAL_OWNER, runId);
    assertPure(pipeline, events);
  });

  it("resumes again when the same attempt opens another gate", async () => {
    const pipeline = await loadEnginePipeline("hitl-four-kinds-proving");
    const { store, runId } = newRunStore();
    const seen: unknown[] = [];
    let round = 0;
    const executor: StageExecutorPort = {
      async runAttempt() {
        return { status: "waiting", gates: [{ gateId: "g1", kind: "free_text", prompt: { n: 1 } }] };
      },
      async resumeAttempt({ answers }) {
        seen.push(answers);
        round += 1;
        if (round === 1) {
          return { status: "waiting", gates: [{ gateId: "g2", kind: "confirm", prompt: { n: 2 } }] };
        }
        return { status: "succeeded", envelope: okEnvelope("done") };
      },
    };
    const input = {
      owner: LOCAL_OWNER,
      runId,
      pipeline,
      pipelineId: "fixture",
      revision: null,
      store,
      executor,
      clock: fixedClock(),
      maxActiveStages: 2,
      signal: new AbortController().signal,
    };
    expect(await runEngine(input)).toEqual({ status: "waiting" });
    await answerGate({ store, owner: LOCAL_OWNER, runId, gateId: "g1", answer: "one", at: "2026-01-01T00:01:00.000Z" });
    expect(await runEngine(input)).toEqual({ status: "waiting" });
    await answerGate({ store, owner: LOCAL_OWNER, runId, gateId: "g2", answer: "two", at: "2026-01-01T00:02:00.000Z" });
    expect(await runEngine(input)).toEqual({ status: "succeeded" });
    expect(seen).toEqual([
      [{ gateId: "g1", answer: "one" }],
      [{ gateId: "g2", answer: "two" }],
    ]);
    assertPure(pipeline, await store.read(LOCAL_OWNER, runId));
  });

  it("holds a resume until every gate opened together is answered", async () => {
    const pipeline = await loadEnginePipeline("hitl-four-kinds-proving");
    const { store, runId } = newRunStore();
    const resumes: unknown[] = [];
    const executor: StageExecutorPort = {
      async runAttempt() {
        return {
          status: "waiting",
          gates: [
            { gateId: "g1", kind: "free_text", prompt: undefined },
            { gateId: "g2", kind: "confirm", prompt: undefined },
          ],
        };
      },
      async resumeAttempt({ answers }) {
        resumes.push(answers);
        return { status: "succeeded", envelope: okEnvelope("done") };
      },
    };
    const input = {
      owner: LOCAL_OWNER,
      runId,
      pipeline,
      pipelineId: "fixture",
      revision: null,
      store,
      executor,
      clock: fixedClock(),
      maxActiveStages: 2,
      signal: new AbortController().signal,
    };
    expect(await runEngine(input)).toEqual({ status: "waiting" });
    await answerGate({ store, owner: LOCAL_OWNER, runId, gateId: "g1", answer: "one", at: "2026-01-01T00:01:00.000Z" });
    expect(await runEngine(input)).toEqual({ status: "waiting" });
    expect(resumes).toEqual([]);
    await answerGate({ store, owner: LOCAL_OWNER, runId, gateId: "g2", answer: "two", at: "2026-01-01T00:02:00.000Z" });
    expect(await runEngine(input)).toEqual({ status: "succeeded" });
    expect(resumes).toEqual([
      [
        { gateId: "g1", answer: "one" },
        { gateId: "g2", answer: "two" },
      ],
    ]);
  });

  it("fails a skipped wait with the current engine's reason and opens no gate", async () => {
    const pipeline = await loadEnginePipeline("parallel-hitl-fork");
    const { store, runId } = newRunStore();
    const executor: StageExecutorPort = {
      async runAttempt({ stageInstanceId }) {
        if (stageInstanceId === "clarify") {
          return { status: "waiting", gates: [{ gateId: "q", kind: "free_text", prompt: { q: true } }] };
        }
        return { status: "succeeded", envelope: okEnvelope(stageInstanceId) };
      },
      async resumeAttempt() {
        throw new Error("resume");
      },
    };
    const outcome = await runEngine({
      owner: LOCAL_OWNER,
      runId,
      pipeline,
      pipelineId: "fixture",
      revision: null,
      store,
      executor,
      clock: fixedClock(),
      maxActiveStages: 4,
      signal: new AbortController().signal,
      skipGates: true,
    });
    expect(outcome).toEqual({ status: "failed" });
    const events = await store.read(LOCAL_OWNER, runId);
    expect(events.some((entry) => entry.event.type === "GateOpened")).toBe(false);
    expect(events.map((entry) => entry.event)).toContainEqual({
      type: "AttemptFailed",
      stageInstanceId: "clarify",
      attempt: 1,
      reason: SKIP_GATES_WAIT_REASON,
    });
    const skipped = events
      .filter((entry) => entry.event.type === "StageSkipped")
      .map((entry) => (entry.event.type === "StageSkipped" ? entry.event.stageInstanceId : ""));
    expect(skipped.sort()).toEqual(["design-doc", "implementation-plan"]);
    assertPure(pipeline, events);
  });

  it("cancels a waiting run without resuming the parked attempt", async () => {
    const pipeline = await loadEnginePipeline("hitl-four-kinds-proving");
    const { store, runId } = newRunStore();
    let resumes = 0;
    const executor: StageExecutorPort = {
      async runAttempt() {
        return { status: "waiting", gates: [{ gateId: "g", kind: "free_text", prompt: undefined }] };
      },
      async resumeAttempt() {
        resumes += 1;
        return { status: "succeeded", envelope: okEnvelope("done") };
      },
    };
    const first = {
      owner: LOCAL_OWNER,
      runId,
      pipeline,
      pipelineId: "fixture",
      revision: null,
      store,
      executor,
      clock: fixedClock(),
      maxActiveStages: 2,
      signal: new AbortController().signal,
    };
    expect(await runEngine(first)).toEqual({ status: "waiting" });
    const aborted = new AbortController();
    aborted.abort();
    const outcome = await runEngine({ ...first, signal: aborted.signal, clock: fixedClock("2026-01-02T00:00:00.000Z") });
    expect(outcome).toEqual({ status: "cancelled" });
    expect(resumes).toBe(0);
    const events = await store.read(LOCAL_OWNER, runId);
    expect(events.at(-1)?.event).toEqual({ type: "RunFinished", status: "cancelled" });
    expect(events.some((entry) => entry.event.type === "RunCancelled")).toBe(true);
    expect(events.some((entry) => entry.event.type === "GateAnswered")).toBe(false);
    const skipped = events
      .filter((entry) => entry.event.type === "StageSkipped")
      .map((entry) => (entry.event.type === "StageSkipped" ? entry.event : undefined));
    expect(skipped.every((event) => event?.reason === "operator")).toBe(true);
    assertPure(pipeline, events);
  });
});

describe("gate scenario logs", () => {
  it("answers a gate while a sibling attempt is still running", async () => {
    const pipeline = await loadEnginePipeline("parallel-hitl-multi-wait");
    const { events } = await newEngineLog(
      pipeline,
      {
        "branch-a": [
          {
            status: "waiting",
            gates: [{ gateId: "a", kind: "free_text" }],
            answers: [answerForGate({ gateId: "a", kind: "free_text" })],
            then: { status: "succeeded", envelope: okEnvelope("branch-a") },
          },
        ],
        "branch-c": [{ status: "succeeded", envelope: okEnvelope("branch-c"), delayMs: 300 }],
      },
      8,
    );
    const answeredAt = events.findIndex(
      (entry) => entry.event.type === "GateAnswered" && entry.event.gateId === "a",
    );
    const siblingDone = events.findIndex(
      (entry) => entry.event.type === "AttemptSucceeded" && entry.event.stageInstanceId === "branch-c",
    );
    expect(answeredAt).toBeGreaterThan(-1);
    expect(answeredAt).toBeLessThan(siblingDone);
    assertPure(pipeline, events);
  });

  it("replays every prefix of each harness gate scenario", async () => {
    for (const [fixture, scenarios] of Object.entries(FIXTURE_SCENARIOS)) {
      for (const scenario of scenarios) {
        if (!scriptHasWait(scenario.script)) continue;
        const pipeline = await loadEnginePipeline(fixture);
        const { events } = await newEngineLog(pipeline, scenario.script, scenario.maxActiveStages ?? 8);
        assertPure(pipeline, events);
      }
    }
  });
});

describe("answerGate", () => {
  async function openedStore(): Promise<{ store: MemoryRunEventStore; runId: string }> {
    const { store, runId } = newRunStore();
    await store.append(LOCAL_OWNER, runId, 0, [
      {
        at,
        event: { type: "RunStarted", pipelineId: "p", revision: null, dag: { stage_ids: ["a"] } },
      },
      { at, event: { type: "AttemptStarted", stageInstanceId: "a", attempt: 1 } },
      {
        at,
        event: { type: "GateOpened", stageInstanceId: "a", attempt: 1, gateId: "g", kind: "confirm", prompt: { q: 1 } },
      },
    ]);
    return { store, runId };
  }

  it("appends GateAnswered for an open gate and refuses a second answer", async () => {
    const { store, runId } = await openedStore();
    expect(openGates(await store.read(LOCAL_OWNER, runId)).map((gate) => gate.prompt)).toEqual([{ q: 1 }]);
    await answerGate({ store, owner: LOCAL_OWNER, runId, gateId: "g", answer: { decision: "accept" }, at });
    expect(openGates(await store.read(LOCAL_OWNER, runId))).toEqual([]);
    const error = await answerGate({
      store,
      owner: LOCAL_OWNER,
      runId,
      gateId: "g",
      answer: { decision: "accept" },
      at,
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(EngineError);
    expect((error as EngineError).code).toBe("ENGINE_GATE_ALREADY_ANSWERED");
  });

  it("refuses an unknown gate and a gate on a finished run", async () => {
    const { store, runId } = await openedStore();
    const missing = await answerGate({ store, owner: LOCAL_OWNER, runId, gateId: "nope", answer: 1, at }).catch(
      (caught: unknown) => caught,
    );
    expect((missing as EngineError).code).toBe("ENGINE_GATE_NOT_FOUND");

    const finished = newRunStore("run-2");
    await finished.store.append(LOCAL_OWNER, finished.runId, 0, [
      { at, event: { type: "RunStarted", pipelineId: "p", revision: null, dag: {} } },
      { at, event: { type: "RunFinished", status: "succeeded" } },
    ]);
    const done = await answerGate({
      store: finished.store,
      owner: LOCAL_OWNER,
      runId: finished.runId,
      gateId: "g",
      answer: 1,
      at,
    }).catch((caught: unknown) => caught);
    expect((done as EngineError).code).toBe("ENGINE_RUN_FINISHED");
  });

  it("retries once after a conflicting append and then records the answer", async () => {
    const { store, runId } = await openedStore();
    let armed = true;
    const racing: RunEventStore = {
      read: (owner, id, options) => store.read(owner, id, options),
      lastSeq: (owner, id) => store.lastSeq(owner, id),
      async append(owner, id, expectedLastSeq, events) {
        if (armed) {
          armed = false;
          await store.append(owner, id, expectedLastSeq, [{ at, event: { type: "TimerFired", timerId: "t" } }]);
          throw new RunEventStoreError("EVENT_SEQ_CONFLICT", id);
        }
        return store.append(owner, id, expectedLastSeq, events);
      },
    };
    await answerGate({ store: racing, owner: LOCAL_OWNER, runId, gateId: "g", answer: "yes", at });
    const events = await store.read(LOCAL_OWNER, runId);
    expect(events.map((entry) => entry.event.type)).toContain("GateAnswered");
    expect(events.map((entry) => entry.event.type)).toContain("TimerFired");
  });

  it("does not answer a gate a conflicting append already answered", async () => {
    const { store, runId } = await openedStore();
    let armed = true;
    const racing: RunEventStore = {
      read: (owner, id, options) => store.read(owner, id, options),
      lastSeq: (owner, id) => store.lastSeq(owner, id),
      async append(owner, id, expectedLastSeq, events) {
        if (armed) {
          armed = false;
          await store.append(owner, id, expectedLastSeq, [
            { at, event: { type: "GateAnswered", gateId: "g", answer: "other" } },
          ]);
          throw new RunEventStoreError("EVENT_SEQ_CONFLICT", id);
        }
        return store.append(owner, id, expectedLastSeq, events);
      },
    };
    const error = await answerGate({ store: racing, owner: LOCAL_OWNER, runId, gateId: "g", answer: "yes", at }).catch(
      (caught: unknown) => caught,
    );
    expect((error as EngineError).code).toBe("ENGINE_GATE_ALREADY_ANSWERED");
    const answers = (await store.read(LOCAL_OWNER, runId)).filter((entry) => entry.event.type === "GateAnswered");
    expect(answers).toHaveLength(1);
  });
});
