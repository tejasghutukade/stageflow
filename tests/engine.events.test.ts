import { describe, expect, it } from "vitest";
import { runEventSchema, type RunEventType } from "../src/engine/events.js";

const env = { status: "success", summary: "ok", artifacts: [] };
const cases: Record<RunEventType, { valid: unknown; invalid: unknown }> = {
  RunStarted: {
    valid: { type: "RunStarted", pipelineId: "p", revision: null, dag: { stage_ids: ["a"] } },
    invalid: { type: "RunStarted", pipelineId: "p", dag: {} },
  },
  StageScheduled: {
    valid: { type: "StageScheduled", stageInstanceId: "a", attempt: 1 },
    invalid: { type: "StageScheduled", stageInstanceId: "a", attempt: 0 },
  },
  AttemptStarted: {
    valid: { type: "AttemptStarted", stageInstanceId: "a", attempt: 1 },
    invalid: { type: "AttemptStarted", stageInstanceId: "", attempt: 1 },
  },
  AttemptSucceeded: {
    valid: { type: "AttemptSucceeded", stageInstanceId: "a", attempt: 1, envelope: env },
    invalid: { type: "AttemptSucceeded", stageInstanceId: "a", attempt: 1, envelope: { status: "x" } },
  },
  AttemptFailed: {
    valid: { type: "AttemptFailed", stageInstanceId: "a", attempt: 2, reason: "boom", code: "E" },
    invalid: { type: "AttemptFailed", stageInstanceId: "a", attempt: 2 },
  },
  StageSkipped: {
    valid: { type: "StageSkipped", stageInstanceId: "a", reason: "join_stalled" },
    invalid: { type: "StageSkipped", stageInstanceId: "a", reason: "bored" },
  },
  VerifyFailed: {
    valid: { type: "VerifyFailed", stageInstanceId: "a", attempt: 1, reason: "bad", failedChecks: [{ id: "score" }] },
    invalid: { type: "VerifyFailed", stageInstanceId: "a", reason: "bad" },
  },
  RetryRequested: {
    valid: { type: "RetryRequested", stageInstanceId: "a", requestedBy: "operator" },
    invalid: { type: "RetryRequested", stageInstanceId: "a", requestedBy: "robot" },
  },
  RecoveryDecided: {
    valid: { type: "RecoveryDecided", stageInstanceId: "a", action: "retry", guidance: "try again" },
    invalid: { type: "RecoveryDecided", stageInstanceId: "a", action: "later" },
  },
  ResumeRequested: {
    valid: { type: "ResumeRequested", stageInstanceId: "a", attempt: 1 },
    invalid: { type: "ResumeRequested", stageInstanceId: "a", attempt: 0 },
  },
  StageAbandoned: {
    valid: { type: "StageAbandoned", stageInstanceId: "a" },
    invalid: { type: "StageAbandoned" },
  },
  RunReopened: {
    valid: { type: "RunReopened", reason: "retry" },
    invalid: { type: "RunReopened", reason: "rerun" },
  },
  GateOpened: {
    valid: { type: "GateOpened", stageInstanceId: "a", attempt: 1, gateId: "g", kind: "confirm" },
    invalid: { type: "GateOpened", stageInstanceId: "a", attempt: 1, gateId: "g", kind: "nope" },
  },
  GateAnswered: {
    valid: { type: "GateAnswered", gateId: "g", answer: { ok: true } },
    invalid: { type: "GateAnswered", answer: 1 },
  },
  LoopSendBackAccepted: {
    valid: {
      type: "LoopSendBackAccepted",
      sourceId: "a",
      sourceAttempt: 1,
      targetId: "b",
      loopId: "loop:a",
      replayId: "loop:a:1",
      replayNumber: 1,
    },
    invalid: {
      type: "LoopSendBackAccepted",
      sourceId: "a",
      sourceAttempt: 1,
      targetId: "b",
      loopId: "loop:a",
      replayId: "loop:a:1",
      replayNumber: 0,
    },
  },
  LoopContinued: {
    valid: { type: "LoopContinued", sourceId: "a", sourceAttempt: 1, loopId: "loop:a", by: "envelope" },
    invalid: { type: "LoopContinued", sourceId: "a", sourceAttempt: 1, loopId: "loop:a", by: "robot" },
  },
  AttemptRejectedAfterSuccess: {
    valid: { type: "AttemptRejectedAfterSuccess", stageInstanceId: "a", attempt: 1, code: "FEEDBACK_MAX_REPLAYS", reason: "r" },
    invalid: { type: "AttemptRejectedAfterSuccess", stageInstanceId: "a", attempt: 1, code: "OTHER", reason: "r" },
  },
  FeedbackLoopParked: {
    valid: { type: "FeedbackLoopParked", sourceId: "a", sourceAttempt: 2, loopId: "loop:a", targetId: "b" },
    invalid: { type: "FeedbackLoopParked", sourceId: "a", sourceAttempt: 0, loopId: "loop:a", targetId: "b" },
  },
  FeedbackLoopDecided: {
    valid: { type: "FeedbackLoopDecided", sourceId: "a", loopId: "loop:a", decision: "extend", reason: "once more" },
    invalid: { type: "FeedbackLoopDecided", sourceId: "a", loopId: "loop:a", decision: "retry" },
  },
  InstancesMinted: {
    valid: { type: "InstancesMinted", emitterId: "a", emitterAttempt: 1, catalogChildId: "c", instanceIds: ["c~1"] },
    invalid: { type: "InstancesMinted", emitterId: "a", catalogChildId: "c", instanceIds: "c~1" },
  },
  FunctionRouteSelected: {
    valid: { type: "FunctionRouteSelected", stageInstanceId: "a", attempt: 2, nextStageIds: ["b"] },
    invalid: { type: "FunctionRouteSelected", stageInstanceId: "a", attempt: 0, nextStageIds: ["b"] },
  },
  SchedulingHalted: {
    valid: { type: "SchedulingHalted", stageInstanceId: "a", code: "ROUTE_IF_FIELD_MISSING", reason: "r" },
    invalid: { type: "SchedulingHalted", stageInstanceId: "a", code: "OTHER", reason: "r" },
  },
  WorkspaceSnapshotted: {
    valid: { type: "WorkspaceSnapshotted", snapshotId: "local:run-1" },
    invalid: { type: "WorkspaceSnapshotted", snapshotId: "" },
  },
  WorkspaceRestored: {
    valid: { type: "WorkspaceRestored", snapshotId: "local:run-1" },
    invalid: { type: "WorkspaceRestored" },
  },
  TimerFired: {
    valid: { type: "TimerFired", timerId: "t" },
    invalid: { type: "TimerFired", timerId: "" },
  },
  RunCancelled: {
    valid: { type: "RunCancelled" },
    invalid: { type: "RunCancelled", reason: 5 },
  },
  RunFinished: {
    valid: { type: "RunFinished", status: "cancelled" },
    invalid: { type: "RunFinished", status: "done" },
  },
};

describe("run event schemas", () => {
  for (const [type, { valid, invalid }] of Object.entries(cases)) {
    it(`${type}: parses a valid example and rejects an invalid one`, () => {
      expect(runEventSchema.safeParse(valid).success).toBe(true);
      expect(runEventSchema.safeParse(invalid).success).toBe(false);
    });
  }

  it("accepts every rejection code of AttemptRejectedAfterSuccess", () => {
    for (const code of ["FEEDBACK_MAX_REPLAYS", "FEEDBACK_LOOP_ACTIVE", "CLONE_MINT_FAILED"]) {
      expect(
        runEventSchema.safeParse({ type: "AttemptRejectedAfterSuccess", stageInstanceId: "a", attempt: 1, code, reason: "r" })
          .success,
      ).toBe(true);
    }
  });

  it("has an example for every event type", () => {
    const types = runEventSchema.options.map((o) => o.shape.type.value).sort();
    expect(Object.keys(cases).sort()).toEqual(types);
  });
});
