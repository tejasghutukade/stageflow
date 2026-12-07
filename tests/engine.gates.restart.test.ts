import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { answerGate } from "../src/engine/gates.js";
import { runEngine, type StageExecutorPort } from "../src/engine/engineLoop.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import { SqliteRunStore } from "../src/runstore/sqlite/SqliteRunStore.js";
import { fixedClock, loadEnginePipeline, okEnvelope } from "./helpers/engineHarness.js";

describe("gates survive a restart", () => {
  it("resumes the parked attempt from a new store and a fresh executor", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-gates-"));
    const pipeline = await loadEnginePipeline("hitl-four-kinds-proving");
    try {
      await park(root, pipeline);
      const store = new SqliteRunStore(root);
      const resumes: unknown[] = [];
      let runs = 0;
      const executor: StageExecutorPort = {
        async runAttempt() {
          runs += 1;
          return { status: "waiting", gates: [{ gateId: "g", kind: "free_text", prompt: { q: 1 } }] };
        },
        async resumeAttempt({ answers }) {
          resumes.push(answers);
          return { status: "succeeded", envelope: okEnvelope("done") };
        },
      };
      await answerGate({
        store: store.runEvents,
        owner: LOCAL_OWNER,
        runId: "run-1",
        gateId: "g",
        answer: "yes",
        at: "2026-01-01T00:10:00.000Z",
      });
      const outcome = await runEngine({
        owner: LOCAL_OWNER,
        runId: "run-1",
        pipeline,
        pipelineId: "fixture",
        revision: null,
        store: store.runEvents,
        executor,
        clock: fixedClock("2026-01-01T00:10:00.000Z"),
        maxActiveStages: 2,
        signal: new AbortController().signal,
      });
      expect(outcome).toEqual({ status: "succeeded" });
      expect(runs).toBe(0);
      expect(resumes).toEqual([[{ gateId: "g", answer: "yes" }]]);
      const events = await store.runEvents.read(LOCAL_OWNER, "run-1");
      expect(events.filter((entry) => entry.event.type === "AttemptStarted")).toHaveLength(1);
      expect(events.at(-1)?.event).toEqual({ type: "RunFinished", status: "succeeded" });
      await store.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

async function park(
  root: string,
  pipeline: Awaited<ReturnType<typeof loadEnginePipeline>>,
): Promise<void> {
  const store = new SqliteRunStore(root);
  await store.createRun({
    owner: LOCAL_OWNER,
    runId: "run-1",
    pipelineId: "hitl-four-kinds-proving",
    taskYaml: "id: sample\ngoal: g\n",
    catalogRevision: null,
  });
  let resumes = 0;
  const executor: StageExecutorPort = {
    async runAttempt() {
      return { status: "waiting", gates: [{ gateId: "g", kind: "free_text", prompt: { q: 1 } }] };
    },
    async resumeAttempt() {
      resumes += 1;
      return { status: "succeeded", envelope: okEnvelope("done") };
    },
  };
  const outcome = await runEngine({
    owner: LOCAL_OWNER,
    runId: "run-1",
    pipeline,
    pipelineId: "fixture",
    revision: null,
    store: store.runEvents,
    executor,
    clock: fixedClock(),
    maxActiveStages: 2,
    signal: new AbortController().signal,
  });
  expect(outcome).toEqual({ status: "waiting" });
  expect(resumes).toBe(0);
  const events = await store.runEvents.read(LOCAL_OWNER, "run-1");
  expect(events.some((entry) => entry.event.type === "RunFinished")).toBe(false);
  expect(events.some((entry) => entry.event.type === "GateOpened")).toBe(true);
  await store.close();
}
