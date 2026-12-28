import { describe, expect, it } from "vitest";
import { stageStallReason, stageTimeoutReason } from "../src/agent/stageTimeout.js";
import { isTimeoutFailure } from "../src/engine/decide.js";
import {
  decide,
  foldRunState,
  STAGE_ABANDONED_REASON,
  type EnginePipeline,
} from "../src/engine/decide.js";
import { runEngine, type AttemptOutcome, type StageExecutorPort } from "../src/engine/engineLoop.js";
import { EngineError } from "../src/engine/errors.js";
import type { StoredRunEvent } from "../src/engine/events.js";
import { abandonStage, decideRecovery, resumeStage, retryStage } from "../src/engine/operatorActions.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import { FIXTURE_SCENARIOS } from "./dualEngine/scenarios.js";
import { loadFixture, runOnNewEngine } from "./dualEngine/runners.js";
import { deepFreeze, fixedClock, loadEnginePipeline, newRunStore, okEnvelope } from "./helpers/engineHarness.js";

const AT = "2026-04-01T00:00:00.000Z";

function assertPure(pipeline: EnginePipeline, events: readonly StoredRunEvent[]): void {
  const frozen = deepFreeze(structuredClone(events));
  deepFreeze(structuredClone(pipeline));
  for (let n = 0; n <= frozen.length; n += 1) {
    const prefix = frozen.slice(0, n);
    expect(decide(pipeline, prefix)).toEqual(decide(pipeline, prefix));
  }
  expect(frozen).toEqual(events);
}

function code(error: unknown): string {
  if (error instanceof EngineError) return error.code;
  throw error;
}

describe("verify, recovery, retry, resume and abandon", () => {
  it("repairs a verify failure with the failed checks, then stops when attempts are used up", async () => {
    const pipeline = await loadEnginePipeline("verify-repair");
    const carries: unknown[] = [];
    const executor: StageExecutorPort = {
      async runAttempt({ stageInstanceId, attempt, carry }) {
        carries.push(carry);
        if (stageInstanceId === "check") {
          return {
            status: "verify_failed",
            envelope: okEnvelope("nope"),
            reason: "Completion verification failed: marker",
            failedChecks: [{ id: "marker", attempt }],
          };
        }
        return { status: "succeeded", envelope: okEnvelope(stageInstanceId) };
      },
      async resumeAttempt() {
        return { status: "failed", reason: "not resumed" };
      },
    };
    const { store, runId } = newRunStore();
    const outcome = await runEngine({
      owner: LOCAL_OWNER,
      runId,
      pipeline,
      pipelineId: "verify-repair",
      revision: null,
      store,
      executor,
      clock: fixedClock(),
      maxActiveStages: 4,
      signal: new AbortController().signal,
    });
    expect(outcome).toEqual({ status: "failed" });
    expect(carries[0]).toBeUndefined();
    expect(carries[1]).toEqual({ failedChecks: [{ id: "marker", attempt: 1 }] });
    const events = await store.read(LOCAL_OWNER, runId);
    const folded = foldRunState(events);
    expect(folded.instances.get("check")).toMatchObject({ state: "failed", attempt: 2 });
    expect(folded.instances.get("next")?.state).toBe("skipped");
    expect(events.filter((entry) => entry.event.type === "VerifyFailed")).toHaveLength(2);
    assertPure(pipeline, events);
  });

  it("parks a manual verify failure until the operator retries with guidance", async () => {
    const pipeline = await loadEnginePipeline("verify-manual");
    const carries: unknown[] = [];
    const executor: StageExecutorPort = {
      async runAttempt({ stageInstanceId, attempt, carry }) {
        carries.push({ stageInstanceId, attempt, carry });
        if (stageInstanceId === "check" && attempt === 1) {
          return {
            status: "verify_failed",
            envelope: okEnvelope("nope"),
            reason: "Completion verification failed: marker",
            failedChecks: [{ id: "marker" }],
          };
        }
        return { status: "succeeded", envelope: okEnvelope(stageInstanceId) };
      },
      async resumeAttempt() {
        return { status: "failed", reason: "not resumed" };
      },
    };
    const { store, runId } = newRunStore();
    const input = {
      owner: LOCAL_OWNER,
      runId,
      pipeline,
      pipelineId: "verify-manual",
      revision: null as string | null,
      store,
      executor,
      clock: fixedClock(),
      maxActiveStages: 4,
      signal: new AbortController().signal,
    };
    expect(await runEngine(input)).toEqual({ status: "recovery_pending" });
    let events = await store.read(LOCAL_OWNER, runId);
    expect(foldRunState(events).instances.get("check")?.state).toBe("recovery_pending");
    expect(foldRunState(events).finished).toBeUndefined();
    await expect(
      retryStage({ store, owner: LOCAL_OWNER, runId, stageInstanceId: "check", at: AT }),
    ).rejects.toMatchObject({ code: "ENGINE_STAGE_NOT_RETRYABLE" });

    await decideRecovery({
      store,
      owner: LOCAL_OWNER,
      runId,
      stageInstanceId: "check",
      action: "retry",
      guidance: "check the score",
      at: AT,
    });
    expect(await runEngine(input)).toEqual({ status: "succeeded" });
    expect(carries).toContainEqual({
      stageInstanceId: "check",
      attempt: 2,
      carry: { guidance: "check the score", failedChecks: [{ id: "marker" }] },
    });
    events = await store.read(LOCAL_OWNER, runId);
    expect(events.some((entry) => entry.event.type === "RunReopened")).toBe(false);
    assertPure(pipeline, events);
  });

  it("keeps a stopped recovery failed", async () => {
    const pipeline = await loadEnginePipeline("verify-manual");
    const executor: StageExecutorPort = {
      async runAttempt({ stageInstanceId }) {
        if (stageInstanceId === "check") {
          return {
            status: "verify_failed",
            envelope: okEnvelope("nope"),
            reason: "Completion verification failed: marker",
          };
        }
        return { status: "succeeded", envelope: okEnvelope(stageInstanceId) };
      },
      async resumeAttempt() {
        return { status: "failed", reason: "not resumed" };
      },
    };
    const { store, runId } = newRunStore();
    const input = {
      owner: LOCAL_OWNER,
      runId,
      pipeline,
      pipelineId: "verify-manual",
      revision: null as string | null,
      store,
      executor,
      clock: fixedClock(),
      maxActiveStages: 4,
      signal: new AbortController().signal,
    };
    expect(await runEngine(input)).toEqual({ status: "recovery_pending" });
    await decideRecovery({
      store,
      owner: LOCAL_OWNER,
      runId,
      stageInstanceId: "check",
      action: "stop",
      at: AT,
    });
    expect(await runEngine(input)).toEqual({ status: "failed" });
    const events = await store.read(LOCAL_OWNER, runId);
    expect(foldRunState(events).instances.get("check")).toMatchObject({
      state: "failed",
      recoveryStopped: true,
    });
    await expect(
      retryStage({ store, owner: LOCAL_OWNER, runId, stageInstanceId: "check", at: AT }),
    ).rejects.toMatchObject({ code: "ENGINE_STAGE_NOT_RETRYABLE" });
    assertPure(pipeline, events);
  });

  it("rejects each operator action that the stage is not eligible for", async () => {
    const pipeline = await loadEnginePipeline("linear-explicit");
    let mode: "fail" | "wait" | "timeout" = "fail";
    const executor: StageExecutorPort = {
      async runAttempt({ stageInstanceId }) {
        if (stageInstanceId !== "clarify") return { status: "succeeded", envelope: okEnvelope(stageInstanceId) };
        if (mode === "wait") return { status: "waiting", gates: [{ gateId: "g", kind: "free_text" }] };
        if (mode === "timeout") {
          return { status: "failed", reason: stageTimeoutReason(1000), code: "STAGE_TIMEOUT" };
        }
        return { status: "failed", reason: "scripted failure" };
      },
      async resumeAttempt() {
        return { status: "succeeded", envelope: okEnvelope("clarify") };
      },
    };
    const { store, runId } = newRunStore();
    const input = {
      owner: LOCAL_OWNER,
      runId,
      pipeline,
      pipelineId: "linear-explicit",
      revision: null as string | null,
      store,
      executor,
      clock: fixedClock(),
      maxActiveStages: 4,
      signal: new AbortController().signal,
    };
    expect(await runEngine(input)).toEqual({ status: "failed" });
    const failed = { store, owner: LOCAL_OWNER, runId, stageInstanceId: "clarify", at: AT };
    await expect(resumeStage(failed)).rejects.toMatchObject({ code: "ENGINE_STAGE_NOT_RESUMABLE" });
    await expect(abandonStage(failed)).rejects.toMatchObject({ code: "ENGINE_STAGE_NOT_ABANDONABLE" });
    await expect(decideRecovery({ ...failed, action: "retry" })).rejects.toMatchObject({
      code: "ENGINE_RECOVERY_NOT_PENDING",
    });
    await expect(
      retryStage({ ...failed, stageInstanceId: "design-doc" }),
    ).rejects.toMatchObject({ code: "ENGINE_STAGE_NOT_RETRYABLE" });

    mode = "wait";
    const waiting = newRunStore("run-wait");
    expect(
      await runEngine({ ...input, store: waiting.store, runId: waiting.runId }),
    ).toEqual({ status: "waiting" });
    const parked = { store: waiting.store, owner: LOCAL_OWNER, runId: waiting.runId, stageInstanceId: "clarify", at: AT };
    await expect(retryStage(parked)).rejects.toMatchObject({ code: "ENGINE_STAGE_NOT_RETRYABLE" });
    await expect(abandonStage(parked)).rejects.toMatchObject({ code: "ENGINE_STAGE_NOT_ABANDONABLE" });

    mode = "timeout";
    const timed = newRunStore("run-timeout");
    expect(await runEngine({ ...input, store: timed.store, runId: timed.runId })).toEqual({ status: "failed" });
    await expect(
      abandonStage({ store: timed.store, owner: LOCAL_OWNER, runId: timed.runId, stageInstanceId: "clarify", at: AT }),
    ).rejects.toMatchObject({ code: "ENGINE_STAGE_NOT_ABANDONABLE" });

    const succeeded = newRunStore("run-ok");
    const okExecutor: StageExecutorPort = {
      async runAttempt({ stageInstanceId }) {
        return { status: "succeeded", envelope: okEnvelope(stageInstanceId) };
      },
      async resumeAttempt() {
        return { status: "failed", reason: "not resumed" };
      },
    };
    expect(
      await runEngine({ ...input, store: succeeded.store, runId: succeeded.runId, executor: okExecutor }),
    ).toEqual({ status: "succeeded" });
    expect(
      code(
        await retryStage({
          store: succeeded.store,
          owner: LOCAL_OWNER,
          runId: succeeded.runId,
          stageInstanceId: "clarify",
          at: AT,
        }).then(
          () => undefined,
          (error: unknown) => error,
        ),
      ),
    ).toBe("ENGINE_RUN_FINISHED");
  });

  it("stops an abandoned attempt's session and records no outcome for it after the abandon (#287)", async () => {
    const pipeline = await loadEnginePipeline("linear-explicit");
    let finish: (outcome: AttemptOutcome) => void = () => undefined;
    let attemptSignal: AbortSignal | undefined;
    const executor: StageExecutorPort = {
      async runAttempt({ stageInstanceId, signal }) {
        if (stageInstanceId !== "clarify") return { status: "succeeded", envelope: okEnvelope(stageInstanceId) };
        attemptSignal = signal;
        return new Promise<AttemptOutcome>((resolve) => {
          finish = resolve;
        });
      },
      async resumeAttempt() {
        return { status: "failed", reason: "not resumed" };
      },
    };
    const { store, runId } = newRunStore();
    const listeners = new Set<() => void>();
    const engine = runEngine({
      owner: LOCAL_OWNER,
      runId,
      pipeline,
      pipelineId: "linear-explicit",
      revision: null,
      store,
      executor,
      clock: fixedClock(),
      maxActiveStages: 4,
      signal: new AbortController().signal,
      nudge: {
        subscribe(listener) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      },
    });
    const started = Date.now();
    while (Date.now() - started < 5_000 && attemptSignal === undefined) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(attemptSignal?.aborted).toBe(false);
    await abandonStage({ store, owner: LOCAL_OWNER, runId, stageInstanceId: "clarify", at: AT });
    for (const listener of [...listeners]) listener();
    // The session is told to stop, as a cancel tells it.
    const waited = Date.now();
    while (Date.now() - waited < 5_000 && attemptSignal?.aborted !== true) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(attemptSignal?.aborted).toBe(true);
    // An outcome that still arrives is dropped: nothing after StageAbandoned says the attempt succeeded.
    finish({ status: "succeeded", envelope: okEnvelope("too late") });
    expect(await engine).toEqual({ status: "failed" });
    const stored = await store.read(LOCAL_OWNER, runId);
    const events = stored.map((entry) => entry.event);
    const abandonedAt = events.findIndex((event) => event.type === "StageAbandoned");
    expect(abandonedAt).toBeGreaterThan(-1);
    const later = events.slice(abandonedAt + 1).filter(
      (event) => (event.type === "AttemptSucceeded" || event.type === "AttemptFailed") && event.stageInstanceId === "clarify",
    );
    expect(later).toEqual([]);
    assertPure(pipeline, stored);
  });

  it("does not let a late success overwrite an abandon", async () => {
    const pipeline = await loadEnginePipeline("linear-explicit");
    let finish: (outcome: AttemptOutcome) => void = () => undefined;
    const executor: StageExecutorPort = {
      async runAttempt({ stageInstanceId }) {
        if (stageInstanceId !== "clarify") return { status: "succeeded", envelope: okEnvelope(stageInstanceId) };
        return new Promise<AttemptOutcome>((resolve) => {
          finish = resolve;
        });
      },
      async resumeAttempt() {
        return { status: "failed", reason: "not resumed" };
      },
    };
    const { store, runId } = newRunStore();
    const engine = runEngine({
      owner: LOCAL_OWNER,
      runId,
      pipeline,
      pipelineId: "linear-explicit",
      revision: null,
      store,
      executor,
      clock: fixedClock(),
      maxActiveStages: 4,
      signal: new AbortController().signal,
    });
    const started = Date.now();
    while (Date.now() - started < 5_000) {
      const events = await store.read(LOCAL_OWNER, runId);
      if (events.some((entry) => entry.event.type === "AttemptStarted")) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await abandonStage({ store, owner: LOCAL_OWNER, runId, stageInstanceId: "clarify", at: AT });
    finish({ status: "succeeded", envelope: okEnvelope("too late") });
    expect(await engine).toEqual({ status: "failed" });
    const events = await store.read(LOCAL_OWNER, runId);
    expect(foldRunState(events).instances.get("clarify")).toMatchObject({
      state: "failed",
      abandoned: true,
      failure: { reason: STAGE_ABANDONED_REASON },
    });
    assertPure(pipeline, events);
  });

  it("resumes an interrupted attempt on the same session", async () => {
    const pipeline = await loadEnginePipeline("linear-explicit");
    const resumes: string[] = [];
    const executor: StageExecutorPort = {
      async runAttempt({ stageInstanceId }) {
        return { status: "succeeded", envelope: okEnvelope(stageInstanceId) };
      },
      async resumeAttempt({ mode }) {
        resumes.push(mode);
        return { status: "succeeded", envelope: okEnvelope("clarify") };
      },
    };
    const { store, runId } = newRunStore();
    await store.append(LOCAL_OWNER, runId, 0, [
      { at: AT, event: { type: "RunStarted", pipelineId: "linear-explicit", revision: null, dag: pipeline.dag } },
      { at: AT, event: { type: "StageScheduled", stageInstanceId: "clarify", attempt: 1 } },
      { at: AT, event: { type: "AttemptStarted", stageInstanceId: "clarify", attempt: 1 } },
    ]);
    await resumeStage({ store, owner: LOCAL_OWNER, runId, stageInstanceId: "clarify", at: AT });
    const continued = await runEngine({
      owner: LOCAL_OWNER,
      runId,
      pipeline,
      pipelineId: "linear-explicit",
      revision: null,
      store,
      executor,
      clock: fixedClock(),
      maxActiveStages: 4,
      signal: new AbortController().signal,
    });
    expect(continued).toEqual({ status: "succeeded" });
    expect(resumes).toEqual(["continue"]);
    const events = await store.read(LOCAL_OWNER, runId);
    expect(
      events.filter((entry) => entry.event.type === "AttemptStarted" && entry.event.stageInstanceId === "clarify"),
    ).toHaveLength(1);
  });

  it("does not let a later verify failure clear an abandon", async () => {
    const pipeline = await loadEnginePipeline("linear-explicit");
    const { store, runId } = newRunStore();
    await store.append(LOCAL_OWNER, runId, 0, [
      { at: AT, event: { type: "RunStarted", pipelineId: "linear-explicit", revision: null, dag: pipeline.dag } },
      { at: AT, event: { type: "StageScheduled", stageInstanceId: "clarify", attempt: 1 } },
      { at: AT, event: { type: "AttemptStarted", stageInstanceId: "clarify", attempt: 1 } },
      { at: AT, event: { type: "StageAbandoned", stageInstanceId: "clarify" } },
      {
        at: AT,
        event: {
          type: "VerifyFailed",
          stageInstanceId: "clarify",
          attempt: 1,
          reason: "Completion verification failed: marker",
        },
      },
    ]);
    expect(foldRunState(await store.read(LOCAL_OWNER, runId)).instances.get("clarify")).toMatchObject({
      state: "failed",
      abandoned: true,
    });
  });

  it("matches the harness scenarios for retry, abandon and resume", async () => {
    const names = ["diamond-fan-in", "parallel-retry-fanout", "linear-explicit"] as const;
    for (const name of names) {
      const pipeline = await loadFixture(name);
      for (const scenario of FIXTURE_SCENARIOS[name] ?? []) {
        const result = await runOnNewEngine(pipeline, scenario.script, 8, scenario.steps);
        assertPure(pipeline, result.events);
        if (scenario.name === "retry root clarify") {
          expect(result.status).toBe("succeeded");
          expect(result.stages.clarify).toMatchObject({ final: "succeeded", attempts: 2 });
          expect(result.stages.research?.final).toBe("succeeded");
          expect(result.stages.validation?.final).toBe("succeeded");
          expect(result.stages.synthesize?.final).toBe("succeeded");
          const joinSkip = result.events.find(
            (entry) => entry.event.type === "StageSkipped" && entry.event.stageInstanceId === "synthesize",
          );
          expect(joinSkip?.event).toMatchObject({ reason: "join_stalled", causeStageInstanceId: "clarify" });
        }
        if (scenario.name === "abandon research") {
          expect(result.status).toBe("failed");
          expect(result.stages.research).toMatchObject({ final: "failed", attempts: 1 });
          expect(result.stages.validation?.final).toBe("succeeded");
          expect(result.stages.synthesize?.final).toBe("not_started");
        }
        if (scenario.name === "retry implementation-plan") {
          expect(result.status).toBe("succeeded");
          expect(result.stages["implementation-plan"]).toMatchObject({ final: "succeeded", attempts: 2 });
          expect(result.stages["design-doc"]).toMatchObject({ final: "succeeded", attempts: 1 });
        }
        if (scenario.name === "resume clarify after timeout") {
          expect(result.status).toBe("succeeded");
          expect(result.stages.clarify).toMatchObject({ final: "succeeded", attempts: 1 });
          expect(result.events.filter((entry) => entry.event.type === "AttemptStarted" && entry.event.stageInstanceId === "clarify")).toHaveLength(1);
          expect(result.events.some((entry) => entry.event.type === "ResumeRequested")).toBe(true);
          expect(result.stages["design-doc"]?.final).toBe("succeeded");
        }
      }
    }
  });

  it("treats a stall reason as a timeout failure", () => {
    expect(isTimeoutFailure({ reason: stageStallReason(180_000) })).toBe(true);
    expect(isTimeoutFailure({ reason: stageStallReason(180_000), code: "STAGE_TIMEOUT" })).toBe(true);
    expect(isTimeoutFailure({ reason: "missing emit_stage_envelope" })).toBe(false);
  });
});
