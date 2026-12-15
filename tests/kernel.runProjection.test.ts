import { describe, expect, it } from "vitest";
import {
  buildStageSnapshotFromStore,
  latestStageExecution,
  MemoryRunStore,
  projectFeedbackHistory,
  projectStageSnapshot,
  type FeedbackLoopRecord,
  type FeedbackReplayRecord,
  type FeedbackReplayStagePassRecord,
  type ForkGenerationRecord,
  type StageExecution,
} from "../src/kernel/index.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";

// Literal expectations for the pure run projection, independent of any store,
// so a change to these functions cannot pass by changing both sides of the
// conformance comparison at once.

function execution(attempt: number, extra: Partial<StageExecution> = {}): StageExecution {
  return {
    run_id: "r1",
    stage_id: "a",
    attempt,
    status: "succeeded",
    verification_outcome: "not_run",
    envelope: null,
    auto_resume_count: 0,
    ...extra,
  } as StageExecution;
}

function loop(loop_id: string, state: FeedbackLoopRecord["state"], created_at: string, updated_at: string): FeedbackLoopRecord {
  return {
    run_id: "r1",
    loop_id,
    source_stage_id: "b",
    source_attempt: 1,
    policy: { target: "a", max_replays: 2, on_max_replays: "wait_for_human", replay_session: "resume" },
    state,
    created_at,
    updated_at,
  };
}

function replay(replay_id: string, loop_id: string, replay_number: number): FeedbackReplayRecord {
  return {
    run_id: "r1",
    replay_id,
    loop_id,
    source_stage_id: "b",
    source_attempt: 1,
    target_stage_id: "a",
    replay_number,
    max_replays: 2,
    replay_session: "resume",
    route_stage_ids: ["a", "b"],
    feedback_envelope: { status: "success", summary: "fix", artifacts: [] },
    status: "scheduled",
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
  } as FeedbackReplayRecord;
}

function pass(replay_id: string, stage_id: string): FeedbackReplayStagePassRecord {
  return { run_id: "r1", replay_id, stage_id, stage_attempt: 2, session_mode: "resume", status: "pending" };
}

function fork(generation_id: string, replay_id?: string): ForkGenerationRecord {
  return {
    run_id: "r1",
    generation_id,
    ...(replay_id !== undefined ? { replay_id } : {}),
    fork_parent_stage_id: "a",
    generation_number: 1,
    clone_stage_ids: [],
    status: "active",
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
  };
}

describe("projectStageSnapshot", () => {
  it("counts attempts and sums cost across every execution row", () => {
    const snapshot = projectStageSnapshot({
      stageId: "a",
      executions: [execution(2, { cost_usd: 2 }), execution(1, { cost_usd: 1 })],
      events: [
        { event: "started", at: "2026-01-01T00:00:00.000Z" },
        { event: "succeeded", at: "2026-01-01T00:01:00.000Z" },
      ],
      envelope: null,
      artifacts: ["stages/a/artifacts/out.md"],
    });
    expect(snapshot).toMatchObject({
      stage_id: "a",
      status: "succeeded",
      attempt_count: 2,
      cost_usd: 3,
      last_at: "2026-01-01T00:01:00.000Z",
      artifacts: ["stages/a/artifacts/out.md"],
    });
  });

  it("counts one attempt and no cost for a stage with no execution row", () => {
    const snapshot = projectStageSnapshot({ stageId: "a", executions: [], events: [], envelope: null, artifacts: [] });
    expect(snapshot.attempt_count).toBe(1);
    expect(snapshot.cost_usd).toBeUndefined();
    expect(snapshot.usage).toBeUndefined();
    expect(snapshot.status).toBe("pending");
  });

  it("picks the latest execution by attempt number, not position", () => {
    expect(latestStageExecution([execution(3), execution(1), execution(2)])?.attempt).toBe(3);
    expect(latestStageExecution([])).toBeNull();
  });
});

describe("projectFeedbackHistory", () => {
  it("groups replays by loop in replay order, passes by stage id, and forks by replay", () => {
    const passes = [pass("R1", "b"), pass("R1", "B_2"), pass("R1", "a"), pass("R2", "a")];
    const replays = [replay("R2", "L1", 2), replay("R1", "L1", 1), replay("X1", "L0", 1)];
    const result = projectFeedbackHistory({
      loops: [loop("L0", "completed", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z"), loop("L1", "active", "2026-01-02T00:00:00.000Z", "2026-01-02T00:00:00.000Z")],
      replays,
      stagePasses: passes,
      forkGenerations: [fork("G1"), fork("G2", "R1"), fork("G3")],
    });
    expect(result.feedback_loops.map((h) => h.loop.loop_id)).toEqual(["L0", "L1"]);
    const l1 = result.feedback_loops[1]!;
    expect(l1.replays.map((r) => r.replay.replay_id)).toEqual(["R1", "R2"]);
    expect(l1.replays[0]!.stage_passes.map((p) => p.stage_id)).toEqual(["B_2", "a", "b"]);
    expect(l1.replays[0]!.fork_generations.map((g) => g.generation_id)).toEqual(["G2"]);
    expect(l1.fork_generations.map((g) => g.generation_id)).toEqual(["G1", "G3"]);
    // Inputs are left in their original order.
    expect(replays.map((r) => r.replay_id)).toEqual(["R2", "R1", "X1"]);
    expect(passes.map((p) => p.stage_id)).toEqual(["b", "B_2", "a", "a"]);
  });

  it("picks the most recently updated active or waiting loop, then the most recently created", () => {
    const result = projectFeedbackHistory({
      loops: [
        loop("old", "active", "2026-01-01T00:00:00.000Z", "2026-01-03T00:00:00.000Z"),
        loop("tie", "waiting_for_human", "2026-01-02T00:00:00.000Z", "2026-01-03T00:00:00.000Z"),
        loop("done", "completed", "2026-01-04T00:00:00.000Z", "2026-01-05T00:00:00.000Z"),
      ],
      replays: [],
      stagePasses: [],
      forkGenerations: [],
    });
    expect(result.active_feedback_loop?.loop_id).toBe("tie");
  });

  it("has no active loop when every loop is closed", () => {
    const result = projectFeedbackHistory({
      loops: [loop("done", "completed", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z")],
      replays: [],
      stagePasses: [],
      forkGenerations: [],
    });
    expect(result).not.toHaveProperty("active_feedback_loop");
  });
});

describe("buildStageSnapshotFromStore", () => {
  it("lists artifacts through listArtifacts for the latest attempt", async () => {
    const store = new MemoryRunStore();
    await store.createRun({ runId: "r1", pipelineId: "p", taskYaml: "id: t\n", catalogRevision: null, owner: LOCAL_OWNER });
    await store.createStageExecution(LOCAL_OWNER, "r1", "a");
    await store.createStageExecution(LOCAL_OWNER, "r1", "a");
    const calls: Array<[string, number]> = [];
    const snapshot = await buildStageSnapshotFromStore(store, LOCAL_OWNER, "r1", "a", "/nonexistent", {
      listArtifacts: async (stageId, attempt) => {
        calls.push([stageId, attempt]);
        return ["remote/out.md"];
      },
    });
    expect(calls).toEqual([["a", 2]]);
    expect(snapshot.artifacts).toEqual(["remote/out.md"]);
    expect(snapshot.attempt_count).toBe(2);
  });

  it("asks for attempt 1 when the stage has no execution row", async () => {
    const store = new MemoryRunStore();
    await store.createRun({ runId: "r1", pipelineId: "p", taskYaml: "id: t\n", catalogRevision: null, owner: LOCAL_OWNER });
    const calls: Array<[string, number]> = [];
    await buildStageSnapshotFromStore(store, LOCAL_OWNER, "r1", "a", "/nonexistent", {
      listArtifacts: async (stageId, attempt) => {
        calls.push([stageId, attempt]);
        return [];
      },
    });
    expect(calls).toEqual([["a", 1]]);
  });
});
