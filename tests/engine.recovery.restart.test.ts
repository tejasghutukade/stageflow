import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { foldRunState } from "../src/engine/decide.js";
import { runEngine, type StageExecutorPort } from "../src/engine/engineLoop.js";
import { decideRecovery } from "../src/engine/operatorActions.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import { SqliteRunStore } from "../src/runstore/sqlite/SqliteRunStore.js";
import { fixedClock, loadEnginePipeline, okEnvelope } from "./helpers/engineHarness.js";

describe("manual recovery survives a restart", () => {
  it("keeps recovery_pending across a store close, then a retry finishes the run", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-recovery-"));
    const pipeline = await loadEnginePipeline("verify-manual");
    try {
      const first = new SqliteRunStore(root);
      await first.createRun({
        owner: LOCAL_OWNER,
        runId: "run-1",
        pipelineId: "verify-manual",
        taskYaml: "id: sample\ngoal: g\n",
        catalogRevision: null,
      });
      const failing: StageExecutorPort = {
        async runAttempt() {
          return {
            status: "verify_failed",
            envelope: okEnvelope("nope"),
            reason: "Completion verification failed: score",
            failedChecks: [{ id: "score" }],
          };
        },
        async resumeAttempt() {
          return { status: "failed", reason: "not resumed" };
        },
      };
      const parked = await runEngine({
        owner: LOCAL_OWNER,
        runId: "run-1",
        pipeline,
        pipelineId: "verify-manual",
        revision: null,
        store: first.runEvents,
        executor: failing,
        clock: fixedClock(),
        maxActiveStages: 2,
        signal: new AbortController().signal,
      });
      expect(parked).toEqual({ status: "recovery_pending" });
      await first.close();

      const second = new SqliteRunStore(root);
      const events = await second.runEvents.read(LOCAL_OWNER, "run-1");
      expect(foldRunState(events).instances.get("check")?.state).toBe("recovery_pending");
      await decideRecovery({
        store: second.runEvents,
        owner: LOCAL_OWNER,
        runId: "run-1",
        stageInstanceId: "check",
        action: "retry",
        guidance: "once more",
        at: "2026-01-01T00:10:00.000Z",
      });
      const carries: unknown[] = [];
      const finishing: StageExecutorPort = {
        async runAttempt({ stageInstanceId, carry }) {
          carries.push({ stageInstanceId, carry });
          return { status: "succeeded", envelope: okEnvelope(stageInstanceId) };
        },
        async resumeAttempt() {
          return { status: "failed", reason: "not resumed" };
        },
      };
      const outcome = await runEngine({
        owner: LOCAL_OWNER,
        runId: "run-1",
        pipeline,
        pipelineId: "verify-manual",
        revision: null,
        store: second.runEvents,
        executor: finishing,
        clock: fixedClock("2026-01-01T00:10:00.000Z"),
        maxActiveStages: 2,
        signal: new AbortController().signal,
      });
      expect(outcome).toEqual({ status: "succeeded" });
      expect(carries[0]).toEqual({
        stageInstanceId: "check",
        carry: { guidance: "once more", failedChecks: [{ id: "score" }] },
      });
      const done = await second.runEvents.read(LOCAL_OWNER, "run-1");
      expect(done.at(-1)?.event).toEqual({ type: "RunFinished", status: "succeeded" });
      await second.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
