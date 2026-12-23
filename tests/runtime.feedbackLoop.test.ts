import { describe, expect, it } from "vitest";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { StagePort } from "../src/agent/port.js";
import { loadPipeline } from "../src/config/loadPipeline.js";
import { loadTaskFromYaml } from "../src/config/loadTask.js";
import { runPipelineDag } from "../src/runtime/pipelineScheduler.js";
import { RunManager } from "../src/runtime/runManager.js";
import { waitRun } from "../src/runread/waitRun.js";
import { projectRun } from "../src/projection/projectRun.js";
import { createRunStore } from "../src/runstore/createStore.js";
import { buildPipelineDagSnapshotFromLoaded } from "../src/runstore/pipelineDagSnapshot.js";
import { pipelinePath, SAMPLE_TASK } from "./helpers/fixturePaths.js";
import { okEnvelope } from "./helpers/envelopes.js";
import { stageKeyedAgent } from "./helpers/stageKeyedAgent.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";

const fixtures = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "fixtures",
);

async function waitFor(
  predicate: () => Promise<boolean> | boolean,
  timeoutMs = 8000,
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("timeout waiting for condition");
}

async function prepareFeedbackLoopRun(pipelineId = "feedback-loop") {
  const root = await mkdtemp(path.join(tmpdir(), "sf-fb-sched-"));
  const store = createRunStore({ rootDir: root });
  const taskYaml = await readFile(SAMPLE_TASK, "utf8");
  const task = loadTaskFromYaml(taskYaml, SAMPLE_TASK);
  const loaded = await loadPipeline(pipelinePath(pipelineId), {
    cwd: fixtures,
  });
  const run = await store.createRun({
    owner: LOCAL_OWNER,
    pipelineId: loaded.pipeline.id,
    taskYaml,
    taskId: task.id,
    pipelineDag: buildPipelineDagSnapshotFromLoaded(loaded),
  });
  return {
    root,
    store,
    task,
    loaded,
    run: { owner: LOCAL_OWNER, runId: run.runId, workspaceDir: run.workspaceDir },
  };
}

describe("runtime feedback-loop scheduler", () => {
  it("send_back replays implement→review and holds submit until continue", async () => {
    const prepared = await prepareFeedbackLoopRun();
    const agent = stageKeyedAgent({
      plan: [{ type: "emit", envelope: okEnvelope("plan-ok") }],
      implement: [
        { type: "emit", envelope: okEnvelope("implement-1") },
        { type: "emit", envelope: okEnvelope("implement-2") },
      ],
      review: [
        {
          type: "emit",
          envelope: okEnvelope("send-back", {
            feedback_loop: { action: "send_back", target: "implement" },
          }),
        },
        {
          type: "emit",
          envelope: okEnvelope("continue", {
            feedback_loop: { action: "continue" },
          }),
        },
      ],
      submit: [{ type: "emit", envelope: okEnvelope("submit-ok") }],
    });

    const result = await runPipelineDag({
      prepared: {
        entryOwner: LOCAL_OWNER,
        ...prepared,
        agent,
        cwd: fixtures,
      },
      maxActiveStagesPerRun: 4,
      executionMode: "inprocess",
    });

    expect(result.ok).toBe(true);
    expect(result.outcome).toBe("succeeded");
    expect(agent.openCounts.get("plan")).toBe(1);
    expect(agent.openCounts.get("implement")).toBe(2);
    expect(agent.openCounts.get("review")).toBe(2);
    expect(agent.openCounts.get("submit")).toBe(1);
    expect(agent.sessionModes.get("implement")?.[1]).toBe("feedback_resume");
    expect(agent.sessionModes.get("review")?.[1]).toBe("feedback_resume");
    expect(agent.feedbackContexts.get("implement")).toBe(1);
    expect(agent.feedbackContexts.get("review")).toBe(1);

    const detail = await prepared.store.readRun(LOCAL_OWNER, prepared.run.runId);
    expect(detail.feedback_loops).toHaveLength(1);
    const history = detail.feedback_loops![0]!;
    expect(history.loop.state).toBe("continued");
    expect(history.replays).toHaveLength(1);
    expect(history.replays[0]!.replay.route_stage_ids).toEqual([
      "implement",
      "review",
    ]);
    expect(history.replays[0]!.stage_passes.map((p) => p.stage_id).sort()).toEqual(
      ["implement", "review"],
    );
  });

  it("after continue, submit runs only once review has continued", async () => {
    const prepared = await prepareFeedbackLoopRun();
    let submitOpenedWhileHeld = false;
    const base = stageKeyedAgent({
      plan: [{ type: "emit", envelope: okEnvelope("plan-ok") }],
      implement: [
        { type: "emit", envelope: okEnvelope("implement-1") },
        { type: "emit", envelope: okEnvelope("implement-2") },
      ],
      review: [
        {
          type: "emit",
          envelope: okEnvelope("send-back", {
            feedback_loop: { action: "send_back", target: "implement" },
          }),
        },
        {
          type: "emit",
          envelope: okEnvelope("continue", {
            feedback_loop: { action: "continue" },
          }),
        },
      ],
      submit: [{ type: "emit", envelope: okEnvelope("submit-ok") }],
    });
    const agent: StagePort = {
      openStage(input) {
        if (
          input.stage.id === "submit" &&
          (base.openCounts.get("review") ?? 0) < 2
        ) {
          submitOpenedWhileHeld = true;
        }
        return base.openStage(input);
      },
      runStage: (input) => base.runStage(input),
    };

    const result = await runPipelineDag({
      prepared: {
        entryOwner: LOCAL_OWNER,
        ...prepared,
        agent,
        cwd: fixtures,
      },
      maxActiveStagesPerRun: 4,
      executionMode: "inprocess",
    });

    expect(result.ok).toBe(true);
    expect(submitOpenedWhileHeld).toBe(false);
    expect(base.openCounts.get("submit")).toBe(1);
  });

  it("max_replays exceeded with require_continue fails closed", async () => {
    const prepared = await prepareFeedbackLoopRun();
    const sendBack = okEnvelope("send-back", {
      feedback_loop: { action: "send_back", target: "implement" },
    });
    const agent = stageKeyedAgent({
      plan: [{ type: "emit", envelope: okEnvelope("plan-ok") }],
      implement: [
        { type: "emit", envelope: okEnvelope("implement-1") },
        { type: "emit", envelope: okEnvelope("implement-2") },
        { type: "emit", envelope: okEnvelope("implement-3") },
      ],
      review: [
        { type: "emit", envelope: sendBack },
        { type: "emit", envelope: sendBack },
        { type: "emit", envelope: sendBack },
      ],
      submit: [{ type: "throw", message: "submit must not run" }],
    });

    const result = await runPipelineDag({
      prepared: {
        entryOwner: LOCAL_OWNER,
        ...prepared,
        agent,
        cwd: fixtures,
      },
      maxActiveStagesPerRun: 4,
      executionMode: "inprocess",
    });

    expect(result.ok).toBe(false);
    expect(result.outcome).toBe("failed");
    expect(result.reason).toMatch(/max_replays/);
    expect(agent.openCounts.get("implement")).toBe(3);
    expect(agent.openCounts.get("review")).toBe(3);
    expect(agent.openCounts.get("submit") ?? 0).toBe(0);

    const detail = await prepared.store.readRun(LOCAL_OWNER, prepared.run.runId);
    const history = detail.feedback_loops![0]!;
    expect(history.replays).toHaveLength(2);
    expect(detail.active_feedback_loop).toBeUndefined();
    expect(history.loop.state).toBe("completed");
    expect(history.replays[history.replays.length - 1]?.replay.status).toBe(
      "failed",
    );

    // Readers (sf runs show, get_run, wait_run) see the run as failed (#316).
    expect(detail.status).toBe("failed");
    expect(detail.failed_stage_id).toBe("review");
    expect(detail.failed_reason).toMatch(/max_replays/);
    const review = detail.stages.find((s) => s.stage_id === "review")!;
    expect(review.attempt_count).toBe(3);
    expect(review.status).toBe("failed");
    expect(detail.stages.find((s) => s.stage_id === "submit")?.status).not.toBe(
      "succeeded",
    );
    const latestEvents = await prepared.store.listStageEvents(
      LOCAL_OWNER,
      prepared.run.runId,
      "review",
      3,
    );
    expect(latestEvents.at(-1)?.event).toBe("failed");
    const firstEvents = await prepared.store.listStageEvents(
      LOCAL_OWNER,
      prepared.run.runId,
      "review",
      1,
    );
    expect(firstEvents.map((e) => e.event)).not.toContain("failed");
    const latestExec = await prepared.store.getLatestStageExecution(
      LOCAL_OWNER,
      prepared.run.runId,
      "review",
    );
    expect(latestExec?.status).toBe("failed");
  });

  it("Host path: get_run and wait_run report a require_continue exhaustion as failed", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-fb-host-"));
    const store = createRunStore({ rootDir: root });
    const sendBack = okEnvelope("send-back", {
      feedback_loop: { action: "send_back", target: "implement" },
    });
    const agent = stageKeyedAgent({
      plan: [{ type: "emit", envelope: okEnvelope("plan-ok") }],
      implement: [
        { type: "emit", envelope: okEnvelope("implement-1") },
        { type: "emit", envelope: okEnvelope("implement-2") },
        { type: "emit", envelope: okEnvelope("implement-3") },
      ],
      review: [
        { type: "emit", envelope: sendBack },
        { type: "emit", envelope: sendBack },
        { type: "emit", envelope: sendBack },
      ],
      submit: [{ type: "throw", message: "submit must not run" }],
    });
    const manager = new RunManager({
      entryOwner: LOCAL_OWNER,
      agent,
      store,
      cwd: fixtures,
    });
    const started = await manager.startRun({
      owner: LOCAL_OWNER,
      task: SAMPLE_TASK,
      pipeline: pipelinePath("feedback-loop"),
    });
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    const waited = await waitRun({
      store,
      owner: LOCAL_OWNER,
      runId: started.runId,
      until: "terminal",
      timeoutMs: 15_000,
    });
    expect(waited.ok).toBe(true);
    if (!waited.ok) return;
    expect(waited.reason).toBe("terminal");
    expect(waited.run.status).toBe("failed");
    expect(waited.run.failed_stage_id).toBe("review");
    expect(waited.run.failed_reason).toMatch(/max_replays/);

    const got = projectRun(await store.readRun(LOCAL_OWNER, started.runId));
    expect(got.status).toBe("failed");
    expect(got.failed_stage_id).toBe("review");
    expect(got.stages.find((s) => s.stage_id === "review")?.status).toBe("failed");
    expect(got.stages.find((s) => s.stage_id === "submit")?.status).not.toBe(
      "succeeded",
    );
  });

  it("duplicate send_back for the same source pass is idempotent", async () => {
    const prepared = await prepareFeedbackLoopRun();
    const sendBack = okEnvelope("send-back", {
      feedback_loop: { action: "send_back", target: "implement" },
    });
    const { acceptFeedbackSendBack } = await import(
      "../src/runtime/feedbackLoopCoordinator.js"
    );
    const loaded = prepared.loaded;
    const reviewNode = loaded.dag.nodes.find((n) => n.id === "review")!;

    await prepared.store.createStageExecution(LOCAL_OWNER, prepared.run.runId, "plan");
    await prepared.store.createStageExecution(LOCAL_OWNER, prepared.run.runId, "implement");
    await prepared.store.createStageExecution(LOCAL_OWNER, prepared.run.runId, "review");

    const first = await acceptFeedbackSendBack({
      owner: LOCAL_OWNER,
      store: prepared.store,
      runId: prepared.run.runId,
      dag: loaded.dag,
      sourceNode: reviewNode,
      sourceAttempt: 1,
      envelope: sendBack,
    });
    expect(first.kind).toBe("accepted");

    const second = await acceptFeedbackSendBack({
      owner: LOCAL_OWNER,
      store: prepared.store,
      runId: prepared.run.runId,
      dag: loaded.dag,
      sourceNode: reviewNode,
      sourceAttempt: 1,
      envelope: sendBack,
    });
    expect(second.kind).toBe("idempotent");
    if (first.kind === "accepted" && second.kind === "idempotent") {
      expect(second.replay.replay_id).toBe(first.replay.replay_id);
    }

    const replays = await prepared.store.listFeedbackReplays(
      LOCAL_OWNER,
      prepared.run.runId,
      first.kind === "rejected" ? "" : first.loop.loop_id,
    );
    expect(replays).toHaveLength(1);
  });

  it("resume send_back keeps prior_stage_attempt on session-origin attempt", async () => {
    const prepared = await prepareFeedbackLoopRun();
    const sendBack = okEnvelope("send-back", {
      feedback_loop: { action: "send_back", target: "implement" },
    });
    const { acceptFeedbackSendBack, loadActiveFeedbackLoopContext } =
      await import("../src/runtime/feedbackLoopCoordinator.js");
    const loaded = prepared.loaded;
    const reviewNode = loaded.dag.nodes.find((n) => n.id === "review")!;

    await prepared.store.createStageExecution(LOCAL_OWNER, prepared.run.runId, "plan");
    await prepared.store.createStageExecution(LOCAL_OWNER, prepared.run.runId, "implement");
    await prepared.store.createStageExecution(LOCAL_OWNER, prepared.run.runId, "review");

    const first = await acceptFeedbackSendBack({
      owner: LOCAL_OWNER,
      store: prepared.store,
      runId: prepared.run.runId,
      dag: loaded.dag,
      sourceNode: reviewNode,
      sourceAttempt: 1,
      envelope: sendBack,
    });
    expect(first.kind).toBe("accepted");
    if (first.kind !== "accepted") return;
    expect(first.launch.priorAttemptByStageId.get("implement")).toBe(1);
    expect(first.launch.launchAttemptByStageId.get("implement")).toBe(2);
    const firstPasses = await prepared.store.listFeedbackReplayStagePasses(
      LOCAL_OWNER,
      prepared.run.runId,
      first.replay.replay_id,
    );
    expect(
      firstPasses.find((p) => p.stage_id === "implement")?.session_origin_attempt,
    ).toBe(1);

    const second = await acceptFeedbackSendBack({
      owner: LOCAL_OWNER,
      store: prepared.store,
      runId: prepared.run.runId,
      dag: loaded.dag,
      sourceNode: reviewNode,
      sourceAttempt: 2,
      envelope: sendBack,
    });
    expect(second.kind).toBe("accepted");
    if (second.kind !== "accepted") return;
    expect(second.launch.priorAttemptByStageId.get("implement")).toBe(1);
    expect(second.launch.launchAttemptByStageId.get("implement")).toBe(3);
    const secondPasses = await prepared.store.listFeedbackReplayStagePasses(
      LOCAL_OWNER,
      prepared.run.runId,
      second.replay.replay_id,
    );
    expect(
      secondPasses.find((p) => p.stage_id === "implement")
        ?.session_origin_attempt,
    ).toBe(1);

    const ctx = await loadActiveFeedbackLoopContext(
      prepared.store,
      LOCAL_OWNER,
      prepared.run.runId,
      "implement",
      loaded.dag,
    );
    expect(ctx?.prior_stage_attempt).toBe(1);
  });

  it("AE4: send_back leaves gated forward children pending; continue then if-skip still applies", async () => {
    const prepared = await prepareFeedbackLoopRun("route-if-all-gated-loop");
    let releaseImplement2: () => void = () => undefined;
    const implement2Gate = new Promise<void>((resolve) => {
      releaseImplement2 = resolve;
    });
    let implement2Reached = false;
    const agent = stageKeyedAgent({
      implement: [
        { type: "emit", envelope: okEnvelope("implement-1") },
        { type: "emit", envelope: okEnvelope("implement-2") },
      ],
      review: [
        {
          type: "emit",
          envelope: okEnvelope("send-back", {
            payload: { verdict: "fail" },
            feedback_loop: { action: "send_back", target: "implement" },
          }),
        },
        {
          type: "emit",
          envelope: okEnvelope("continue", {
            payload: { verdict: "fail" },
            feedback_loop: { action: "continue" },
          }),
        },
      ],
      submit: [{ type: "throw", message: "submit must not run" }],
    });
    const gated: StagePort = {
      openStage(input) {
        const handle = agent.openStage(input);
        if (
          input.stage.id === "implement" &&
          (agent.openCounts.get("implement") ?? 0) === 2
        ) {
          implement2Reached = true;
          return {
            ...handle,
            next: async () => {
              await implement2Gate;
              return handle.next();
            },
          };
        }
        return handle;
      },
      runStage: (input) => agent.runStage(input),
    };

    const runPromise = runPipelineDag({
      prepared: {
        entryOwner: LOCAL_OWNER,
        ...prepared,
        agent: gated,
        cwd: fixtures,
      },
      maxActiveStagesPerRun: 4,
      executionMode: "inprocess",
    });

    await waitFor(() => implement2Reached);
    {
      const detail = await prepared.store.readRun(LOCAL_OWNER, prepared.run.runId);
      expect(
        detail.stages.find((s) => s.stage_id === "submit")?.status ?? "pending",
      ).toBe("pending");
    }
    expect(agent.openCounts.get("submit") ?? 0).toBe(0);

    releaseImplement2();
    const result = await runPromise;
    expect(result.ok).toBe(true);
    expect(result.outcome).toBe("succeeded");
    expect(agent.openCounts.get("submit") ?? 0).toBe(0);
    const detail = await prepared.store.readRun(LOCAL_OWNER, prepared.run.runId);
    expect(detail.stages.find((s) => s.stage_id === "submit")?.status).toBe(
      "skipped",
    );
  });
});
