import { describe, expect, it } from "vitest";
import {
  decide,
  foldRunState,
  type Command,
  type EnginePipeline,
} from "../src/engine/decide.js";
import type { RunEvent, StoredRunEvent } from "../src/engine/events.js";
import type { StageEnvelope } from "../src/types/envelope.js";
import { deepFreeze, loadEnginePipeline, okEnvelope } from "./helpers/engineHarness.js";

const AT = "2026-01-01T00:00:00.000Z";

function logOf(pipeline: EnginePipeline, ...events: RunEvent[]): StoredRunEvent[] {
  const all: RunEvent[] = [
    { type: "RunStarted", pipelineId: "fixture", revision: null, dag: pipeline.dag },
    ...events,
  ];
  return all.map((event, index) => ({ runId: "run-1", seq: index + 1, at: AT, v: 1, event }));
}

const sendBackTo = (target: string): StageEnvelope => ({
  ...okEnvelope("send-back"),
  feedback_loop: { action: "send_back", target },
});
const continued: StageEnvelope = { ...okEnvelope("continue"), feedback_loop: { action: "continue" } };

function ran(stage: string, attempt: number, envelope: StageEnvelope): RunEvent[] {
  return [
    { type: "StageScheduled", stageInstanceId: stage, attempt },
    { type: "AttemptStarted", stageInstanceId: stage, attempt },
    { type: "AttemptSucceeded", stageInstanceId: stage, attempt, envelope },
  ];
}

const accepted = (
  attempt: number,
  replayNumber: number,
  target = "implement",
): RunEvent => ({
  type: "LoopSendBackAccepted",
  sourceId: "review",
  sourceAttempt: attempt,
  targetId: target,
  loopId: "loop:review",
  replayId: `loop:review:${replayNumber}`,
  replayNumber,
});

/** plan, implement and review ran once; review sent back. */
function firstSendBack(pipeline: EnginePipeline, target = "implement"): RunEvent[] {
  void pipeline;
  return [
    ...ran("plan", 1, okEnvelope("plan")),
    ...ran("implement", 1, okEnvelope("implement")),
    ...ran("review", 1, sendBackTo(target)),
  ];
}

function types(commands: Command[]): string[] {
  return commands.map((command) =>
    "stageInstanceId" in command ? `${command.type}:${command.stageInstanceId}` : command.type,
  );
}

describe("decide: feedback loop send-back", () => {
  it("returns one AcceptSendBack, the same on every call", async () => {
    const pipeline = await loadEnginePipeline("feedback-loop");
    const events = deepFreeze(logOf(pipeline, ...firstSendBack(pipeline)));
    const expected: Command = {
      type: "AcceptSendBack",
      sourceId: "review",
      sourceAttempt: 1,
      targetId: "implement",
      loopId: "loop:review",
      replayId: "loop:review:1",
      replayNumber: 1,
    };
    expect(decide(pipeline, events)).toEqual([expected]);
    expect(decide(pipeline, events)).toEqual([expected]);
  });

  it("returns nothing for an attempt that already has an accepted send-back", async () => {
    const pipeline = await loadEnginePipeline("feedback-loop");
    const events = logOf(pipeline, ...firstSendBack(pipeline), accepted(1, 1));
    expect(decide(pipeline, events).map((c) => c.type)).not.toContain("AcceptSendBack");
  });

  it("resets the route to pending with the feedback context for the next attempt", async () => {
    const pipeline = await loadEnginePipeline("feedback-loop");
    const events = logOf(pipeline, ...firstSendBack(pipeline), accepted(1, 1));
    const folded = foldRunState(events);
    expect(folded.instances.get("implement")?.state).toBe("pending");
    expect(folded.instances.get("review")?.state).toBe("pending");
    expect(folded.instances.get("plan")?.state).toBe("succeeded");

    const [command, ...rest] = decide(pipeline, events);
    expect(rest).toEqual([]);
    expect(command).toMatchObject({ type: "ScheduleStage", stageInstanceId: "implement", attempt: 2 });
    const carry = command?.type === "ScheduleStage" ? command.carry : undefined;
    expect(carry?.sessionMode).toBe("feedback_resume");
    expect(carry?.feedback).toEqual({
      loop_id: "loop:review",
      replay_id: "loop:review:1",
      source_stage_id: "review",
      target_stage_id: "implement",
      feedback_envelope: sendBackTo("implement"),
      replay_number: 1,
      max_replays: 2,
      remaining_replays: 1,
      is_final_replay: false,
      replay_session: "resume",
      route_stage_ids: ["implement", "review"],
      prior_stage_attempt: 1,
    });
    expect(carry?.feedback).not.toHaveProperty("active_fork_generation_id");
    expect(carry?.feedback).not.toHaveProperty("active_fork_clone_stage_ids");
  });

  it("marks the last replay final and keeps resuming the first session", async () => {
    const pipeline = await loadEnginePipeline("feedback-loop");
    const events = logOf(
      pipeline,
      ...firstSendBack(pipeline),
      accepted(1, 1),
      ...ran("implement", 2, okEnvelope("implement")),
      ...ran("review", 2, sendBackTo("implement")),
      accepted(2, 2),
    );
    const [command] = decide(pipeline, events);
    expect(command).toMatchObject({ type: "ScheduleStage", stageInstanceId: "implement", attempt: 3 });
    const feedback = command?.type === "ScheduleStage" ? command.carry?.feedback : undefined;
    expect(feedback).toMatchObject({
      replay_number: 2,
      max_replays: 2,
      remaining_replays: 0,
      is_final_replay: true,
      prior_stage_attempt: 1,
    });
  });

  it("uses a new session and the previous attempt as prior for replay_session new_session", async () => {
    const pipeline = await loadEnginePipeline("route-loop-new-session");
    const events = logOf(
      pipeline,
      ...firstSendBack(pipeline),
      accepted(1, 1),
      ...ran("implement", 2, okEnvelope("implement")),
      ...ran("review", 2, sendBackTo("implement")),
      accepted(2, 2),
    );
    const [command] = decide(pipeline, events);
    const carry = command?.type === "ScheduleStage" ? command.carry : undefined;
    expect(carry?.sessionMode).toBe("new_session");
    expect(carry?.feedback?.replay_session).toBe("new_session");
    expect(carry?.feedback?.prior_stage_attempt).toBe(2);
  });

  it("keeps the feedback carry when a replayed stage is retried", async () => {
    const pipeline = await loadEnginePipeline("feedback-loop");
    const events = logOf(
      pipeline,
      ...firstSendBack(pipeline),
      accepted(1, 1),
      { type: "StageScheduled", stageInstanceId: "implement", attempt: 2 },
      { type: "AttemptStarted", stageInstanceId: "implement", attempt: 2 },
      { type: "AttemptFailed", stageInstanceId: "implement", attempt: 2, reason: "boom" },
      { type: "RunFinished", status: "failed" },
      { type: "RunReopened", reason: "retry" },
      { type: "RetryRequested", stageInstanceId: "implement", requestedBy: "operator" },
    );
    const retry = decide(pipeline, events).find((c) => c.type === "ScheduleStage");
    expect(retry).toMatchObject({ stageInstanceId: "implement", attempt: 3 });
    const carry = retry?.type === "ScheduleStage" ? retry.carry : undefined;
    expect(carry?.sessionMode).toBe("feedback_resume");
    expect(carry?.feedback?.replay_number).toBe(1);
  });
});

describe("decide: stages held after the source", () => {
  it("never schedules or skips a held stage between the send-back and the continue", async () => {
    const pipeline = await loadEnginePipeline("feedback-loop");
    const head = [...firstSendBack(pipeline)];
    // Every prefix from the send-back's success to the second review succeeding with continue.
    const tail: RunEvent[] = [
      accepted(1, 1),
      ...ran("implement", 2, okEnvelope("implement")),
      ...ran("review", 2, continued),
    ];
    for (let n = 0; n <= tail.length; n += 1) {
      const commands = decide(pipeline, logOf(pipeline, ...head, ...tail.slice(0, n)));
      expect(types(commands).filter((entry) => entry.endsWith(":submit")), `prefix ${n}`).toEqual([]);
    }
    const ending = decide(pipeline, logOf(pipeline, ...head, ...tail));
    expect(ending).toEqual([
      { type: "ContinueLoop", sourceId: "review", sourceAttempt: 2, loopId: "loop:review" },
    ]);
    const released = decide(
      pipeline,
      logOf(pipeline, ...head, ...tail, {
        type: "LoopContinued",
        sourceId: "review",
        sourceAttempt: 2,
        loopId: "loop:review",
        by: "envelope",
      }),
    );
    expect(released).toMatchObject([{ type: "ScheduleStage", stageInstanceId: "submit", attempt: 1 }]);
    expect(foldRunState(logOf(pipeline, ...head, ...tail)).instances.get("implement")?.replayCarry).toBeDefined();
    expect(
      foldRunState(
        logOf(pipeline, ...head, ...tail, {
          type: "LoopContinued",
          sourceId: "review",
          sourceAttempt: 2,
          loopId: "loop:review",
          by: "envelope",
        }),
      ).instances.get("implement")?.replayCarry,
    ).toBeUndefined();
  });

  it("holds every descendant of the source, not only its children", async () => {
    const pipeline = await loadEnginePipeline("feedback-loop");
    const events = logOf(pipeline, ...firstSendBack(pipeline), accepted(1, 1));
    const folded = foldRunState(events);
    expect(folded.loops.get("review")?.active).toBe(true);
    // submit is the only descendant here; a continue with no active replay needs no event.
    const noReplay = logOf(
      pipeline,
      ...ran("plan", 1, okEnvelope("plan")),
      ...ran("implement", 1, okEnvelope("implement")),
      ...ran("review", 1, continued),
    );
    expect(decide(pipeline, noReplay)).toMatchObject([{ type: "ScheduleStage", stageInstanceId: "submit" }]);
  });

  it("does not release a held stage while the send-back is still unresolved", async () => {
    const pipeline = await loadEnginePipeline("feedback-loop");
    const commands = decide(pipeline, logOf(pipeline, ...firstSendBack(pipeline)));
    expect(types(commands)).toEqual(["AcceptSendBack"]);
  });
});

describe("decide: past max_replays", () => {
  const twoReplays = (pipeline: EnginePipeline): RunEvent[] => [
    ...firstSendBack(pipeline),
    accepted(1, 1),
    ...ran("implement", 2, okEnvelope("implement")),
    ...ran("review", 2, sendBackTo("implement")),
    accepted(2, 2),
    ...ran("implement", 3, okEnvelope("implement")),
    ...ran("review", 3, sendBackTo("implement")),
  ];

  it("rejects the send-back with require_continue", async () => {
    const pipeline = await loadEnginePipeline("feedback-loop");
    const events = logOf(pipeline, ...twoReplays(pipeline));
    expect(decide(pipeline, events)).toEqual([
      {
        type: "RejectAfterSuccess",
        stageInstanceId: "review",
        attempt: 3,
        code: "FEEDBACK_MAX_REPLAYS",
        reason: "feedback loop exceeded max_replays (2); require_continue",
      },
    ]);
  });

  it("fails the source and applies the normal failure rules after the rejection", async () => {
    const pipeline = await loadEnginePipeline("feedback-loop");
    const events = logOf(pipeline, ...twoReplays(pipeline), {
      type: "AttemptRejectedAfterSuccess",
      stageInstanceId: "review",
      attempt: 3,
      code: "FEEDBACK_MAX_REPLAYS",
      reason: "feedback loop exceeded max_replays (2); require_continue",
    });
    const review = foldRunState(events).instances.get("review");
    expect(review?.state).toBe("failed");
    expect(review?.envelope).toBeUndefined();
    expect(review?.failure).toEqual({
      reason: "feedback loop exceeded max_replays (2); require_continue",
      code: "FEEDBACK_MAX_REPLAYS",
    });
    expect(decide(pipeline, events)).toEqual([
      { type: "SkipStage", stageInstanceId: "submit", reason: "upstream_failed", causeStageInstanceId: "review" },
    ]);
  });

  it("parks the send-back with wait_for_human, and the run neither finishes nor schedules", async () => {
    const pipeline = await loadEnginePipeline("feedback-loop-wait-human");
    const events = logOf(
      pipeline,
      ...firstSendBack(pipeline),
      accepted(1, 1),
      ...ran("implement", 2, okEnvelope("implement")),
      ...ran("review", 2, sendBackTo("implement")),
    );
    expect(decide(pipeline, events)).toEqual([
      { type: "ParkSendBack", sourceId: "review", sourceAttempt: 2, loopId: "loop:review", targetId: "implement" },
    ]);
    const parked = logOf(pipeline, ...events.map((e) => e.event).slice(1), {
      type: "FeedbackLoopParked",
      sourceId: "review",
      sourceAttempt: 2,
      loopId: "loop:review",
      targetId: "implement",
    });
    expect(foldRunState(parked).instances.get("review")?.state).toBe("feedback_pending");
    expect(decide(pipeline, parked)).toEqual([]);
  });

  it("raises the effective max by one for every extend decision", async () => {
    const pipeline = await loadEnginePipeline("feedback-loop-wait-human");
    const base: RunEvent[] = [
      ...firstSendBack(pipeline),
      accepted(1, 1),
      ...ran("implement", 2, okEnvelope("implement")),
      ...ran("review", 2, sendBackTo("implement")),
      { type: "FeedbackLoopParked", sourceId: "review", sourceAttempt: 2, loopId: "loop:review", targetId: "implement" },
    ];
    const extend: RunEvent = { type: "FeedbackLoopDecided", sourceId: "review", loopId: "loop:review", decision: "extend" };

    expect(decide(pipeline, logOf(pipeline, ...base, extend))).toEqual([
      {
        type: "AcceptSendBack",
        sourceId: "review",
        sourceAttempt: 2,
        targetId: "implement",
        loopId: "loop:review",
        replayId: "loop:review:2",
        replayNumber: 2,
      },
    ]);

    const afterExtend: RunEvent[] = [
      ...base,
      extend,
      accepted(2, 2),
      ...ran("implement", 3, okEnvelope("implement")),
      ...ran("review", 3, sendBackTo("implement")),
    ];
    const next = decide(pipeline, logOf(pipeline, ...afterExtend));
    expect(next).toMatchObject([{ type: "ParkSendBack", sourceAttempt: 3 }]);
    const acceptedAt = afterExtend.findIndex((e) => e.type === "LoopSendBackAccepted" && e.replayNumber === 2);
    const [replay] = decide(pipeline, logOf(pipeline, ...afterExtend.slice(0, acceptedAt + 1)));
    expect(replay).toMatchObject({ type: "ScheduleStage", stageInstanceId: "implement", attempt: 3 });
    expect(replay?.type === "ScheduleStage" ? replay.carry?.feedback?.max_replays : undefined).toBe(2);
  });

  it("an operator continue releases the held stages, an abandon fails the source", async () => {
    const pipeline = await loadEnginePipeline("feedback-loop-wait-human");
    const parked: RunEvent[] = [
      ...firstSendBack(pipeline),
      accepted(1, 1),
      ...ran("implement", 2, okEnvelope("implement")),
      ...ran("review", 2, sendBackTo("implement")),
      { type: "FeedbackLoopParked", sourceId: "review", sourceAttempt: 2, loopId: "loop:review", targetId: "implement" },
    ];
    const proceed = logOf(
      pipeline,
      ...parked,
      { type: "FeedbackLoopDecided", sourceId: "review", loopId: "loop:review", decision: "continue" },
      { type: "LoopContinued", sourceId: "review", sourceAttempt: 2, loopId: "loop:review", by: "operator" },
    );
    expect(foldRunState(proceed).instances.get("review")?.state).toBe("succeeded");
    expect(decide(pipeline, proceed)).toMatchObject([{ type: "ScheduleStage", stageInstanceId: "submit" }]);

    const abandon = logOf(pipeline, ...parked, {
      type: "FeedbackLoopDecided",
      sourceId: "review",
      loopId: "loop:review",
      decision: "abandon",
    });
    const review = foldRunState(abandon).instances.get("review");
    expect(review?.state).toBe("failed");
    expect(review?.failure?.reason).toBe("feedback loop abandoned after max_replays (1)");
    expect(decide(pipeline, abandon)).toMatchObject([
      { type: "SkipStage", stageInstanceId: "submit", reason: "upstream_failed", causeStageInstanceId: "review" },
    ]);

    const reasoned = logOf(pipeline, ...parked, {
      type: "FeedbackLoopDecided",
      sourceId: "review",
      loopId: "loop:review",
      decision: "abandon",
      reason: " operator abandoned loop ",
    });
    expect(foldRunState(reasoned).instances.get("review")?.failure?.reason).toBe("operator abandoned loop");
  });
});

describe("decide: feedback loop edge cases", () => {
  it("ignores a second LoopSendBackAccepted for the same source attempt", async () => {
    const pipeline = await loadEnginePipeline("feedback-loop");
    const once = logOf(pipeline, ...firstSendBack(pipeline), accepted(1, 1));
    const twice = logOf(pipeline, ...firstSendBack(pipeline), accepted(1, 1), accepted(1, 1));
    expect(foldRunState(twice).loops.get("review")?.replays).toBe(1);
    expect(decide(pipeline, twice)).toEqual(decide(pipeline, once));
  });

  it("skips the stages after a source that fails for good during a replay", async () => {
    const pipeline = await loadEnginePipeline("feedback-loop");
    const events = logOf(
      pipeline,
      ...firstSendBack(pipeline),
      accepted(1, 1),
      ...ran("implement", 2, okEnvelope("implement")),
      { type: "StageScheduled", stageInstanceId: "review", attempt: 2 },
      { type: "AttemptStarted", stageInstanceId: "review", attempt: 2 },
      { type: "AttemptFailed", stageInstanceId: "review", attempt: 2, reason: "boom" },
    );
    expect(decide(pipeline, events)).toEqual([
      { type: "SkipStage", stageInstanceId: "submit", reason: "upstream_failed", causeStageInstanceId: "review" },
    ]);
  });

  it("does not hold stages for a send_back whose target is not an ancestor", async () => {
    const pipeline = await loadEnginePipeline("feedback-loop");
    const events = logOf(
      pipeline,
      ...ran("plan", 1, okEnvelope("plan")),
      ...ran("implement", 1, okEnvelope("implement")),
      ...ran("review", 1, sendBackTo("submit")),
    );
    expect(types(decide(pipeline, events))).toEqual(["ScheduleStage:submit"]);
  });

  it("keeps the replay carry through a gate, a failure and a retry", async () => {
    const pipeline = await loadEnginePipeline("feedback-loop");
    const events = logOf(
      pipeline,
      ...firstSendBack(pipeline),
      accepted(1, 1),
      { type: "StageScheduled", stageInstanceId: "implement", attempt: 2 },
      { type: "AttemptStarted", stageInstanceId: "implement", attempt: 2 },
      { type: "GateOpened", stageInstanceId: "implement", attempt: 2, gateId: "g", kind: "free_text" },
    );
    expect(foldRunState(events).instances.get("implement")).toMatchObject({ state: "waiting" });
    expect(foldRunState(events).instances.get("implement")?.replayCarry?.sessionMode).toBe("feedback_resume");
    const retried = logOf(
      pipeline,
      ...events.map((e) => e.event).slice(1),
      { type: "GateAnswered", gateId: "g", answer: "yes" },
      { type: "AttemptFailed", stageInstanceId: "implement", attempt: 2, reason: "boom" },
      { type: "StageSkipped", stageInstanceId: "review", reason: "upstream_failed", causeStageInstanceId: "implement" },
      { type: "StageSkipped", stageInstanceId: "submit", reason: "upstream_failed", causeStageInstanceId: "review" },
      { type: "RunFinished", status: "failed" },
      { type: "RunReopened", reason: "retry" },
      { type: "RetryRequested", stageInstanceId: "implement", requestedBy: "operator" },
    );
    const folded = foldRunState(retried);
    expect(folded.instances.get("review")?.replayCarry?.feedback.replay_number).toBe(1);
    const retry = decide(pipeline, retried).find((c) => c.type === "ScheduleStage");
    expect(retry?.type === "ScheduleStage" ? retry.carry?.sessionMode : undefined).toBe("feedback_resume");
  });
});

describe("decide: a second loop while one is active", () => {
  const twoSent = (pipeline: EnginePipeline, ...extra: RunEvent[]) =>
    logOf(
      pipeline,
      ...ran("draft", 1, okEnvelope("draft")),
      ...ran("check-a", 1, sendBackTo("draft")),
      ...ran("check-b", 1, sendBackTo("draft")),
      ...extra,
    );

  it("accepts the first send-back and rejects the other in the same pass", async () => {
    const pipeline = await loadEnginePipeline("feedback-loop-two-sources");
    expect(decide(pipeline, twoSent(pipeline))).toEqual([
      {
        type: "AcceptSendBack",
        sourceId: "check-a",
        sourceAttempt: 1,
        targetId: "draft",
        loopId: "loop:check-a",
        replayId: "loop:check-a:1",
        replayNumber: 1,
      },
      {
        type: "RejectAfterSuccess",
        stageInstanceId: "check-b",
        attempt: 1,
        code: "FEEDBACK_LOOP_ACTIVE",
        reason: 'run already has an active feedback loop from "check-a"',
      },
    ]);
  });

  it("rejects a send-back that arrives while the first loop is replaying", async () => {
    const pipeline = await loadEnginePipeline("feedback-loop-two-sources");
    const events = logOf(
      pipeline,
      ...ran("draft", 1, okEnvelope("draft")),
      ...ran("check-a", 1, sendBackTo("draft")),
      {
        type: "LoopSendBackAccepted",
        sourceId: "check-a",
        sourceAttempt: 1,
        targetId: "draft",
        loopId: "loop:check-a",
        replayId: "loop:check-a:1",
        replayNumber: 1,
      },
      ...ran("check-b", 1, sendBackTo("draft")),
    );
    const commands = decide(pipeline, events);
    expect(commands.find((c) => c.type === "RejectAfterSuccess")).toMatchObject({
      stageInstanceId: "check-b",
      code: "FEEDBACK_LOOP_ACTIVE",
    });
    expect(commands.some((c) => c.type === "AcceptSendBack")).toBe(false);
  });
});
