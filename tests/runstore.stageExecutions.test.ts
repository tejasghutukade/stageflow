import { describe, expect, it } from "vitest";
import { access, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { createRunStore } from "../src/runstore/createStore.js";
import type { RunStore } from "../src/runstore/port.js";
import type { StageUsage } from "../src/types/usage.js";
import { linearCompatDagSnapshot } from "../src/runstore/pipelineDagSnapshot.js";
import { SqliteRunStore } from "../src/runstore/sqlite/SqliteRunStore.js";
import {
  attemptAgentDir,
  attemptArtifactsDir,
  attemptEnvelopePath,
  attemptLogPath,
  attemptWorkspaceDir,
} from "../src/runstore/workspaceLayout.js";
import { plantDiskEraRun } from "./helpers/plantDiskEraRun.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";

const kinds = ["sqlite"] as const;

async function seedTwoAttempts(
  store: RunStore,
  runId: string,
  stageId: string,
) {
  await store.createStageExecution(LOCAL_OWNER, runId, stageId);
  await store.appendStageEvent(LOCAL_OWNER, runId, stageId, { event: "started" }, { attempt: 1 });
  await store.appendStageEvent(
    LOCAL_OWNER,
    runId,
    stageId,
    { event: "failed", reason: "fail" },
    { attempt: 1 },
  );
  await store.updateStageExecution(LOCAL_OWNER, runId, stageId, 1, {
    status: "failed",
    envelope: { status: "failure", summary: "fail", artifacts: [] },
  });

  await store.createStageExecution(LOCAL_OWNER, runId, stageId);
  await store.ensureAttemptWorkspace(LOCAL_OWNER, runId, stageId, 2);
  await store.appendStageEvent(LOCAL_OWNER, runId, stageId, { event: "started" }, { attempt: 2 });
  await store.appendStageEvent(LOCAL_OWNER, runId, stageId, { event: "succeeded" }, { attempt: 2 });
  await store.updateStageExecution(LOCAL_OWNER, runId, stageId, 2, {
    status: "succeeded",
    envelope: { status: "success", summary: "ok", artifacts: [] },
  });
}

describe.each(kinds)("stage executions (%s)", (kind) => {
  it("assigns sequential attempt numbers", async () => {
    const root = await mkdtemp(path.join(tmpdir(), `sf-exec-seq-${kind}-`));
    const store = createRunStore({ rootDir: root, kind });
    const run = await store.createRun({
      owner: LOCAL_OWNER,
      pipelineId: "docs-only",
      taskYaml: "id: t\ngoal: g\n",
    });

    const first = await store.createStageExecution(LOCAL_OWNER, run.runId, "build");
    const second = await store.createStageExecution(LOCAL_OWNER, run.runId, "build");
    const third = await store.createStageExecution(LOCAL_OWNER, run.runId, "build");

    expect(first.attempt).toBe(1);
    expect(second.attempt).toBe(2);
    expect(third.attempt).toBe(3);
    expect(first.status).toBe("pending");
    expect(first.verification_outcome).toBe("not_run");

    await store.updateStageExecution(LOCAL_OWNER, run.runId, "build", 1, {
      verification_outcome: "failed",
    });
    await expect(
      store.getStageExecution(LOCAL_OWNER, run.runId, "build", 1),
    ).resolves.toMatchObject({ verification_outcome: "failed" });
  });

  it("AE1: lists two attempts with distinct statuses", async () => {
    const root = await mkdtemp(path.join(tmpdir(), `sf-exec-ae1-${kind}-`));
    const store = createRunStore({ rootDir: root, kind });
    const run = await store.createRun({
      owner: LOCAL_OWNER,
      pipelineId: "docs-only",
      taskYaml: "id: t\ngoal: g\n",
    });

    await seedTwoAttempts(store, run.runId, "build");

    const executions = await store.listStageExecutions(LOCAL_OWNER, run.runId, "build");
    expect(executions).toHaveLength(2);
    expect(executions[0]?.attempt).toBe(1);
    expect(executions[1]?.attempt).toBe(2);
    expect(executions[0]?.status).toBe("failed");
    expect(executions[1]?.status).toBe("succeeded");
  });

  it("AE2: retains attempt 1 envelope after attempt 2 succeeds", async () => {
    const root = await mkdtemp(path.join(tmpdir(), `sf-exec-ae2-${kind}-`));
    const store = createRunStore({ rootDir: root, kind });
    const run = await store.createRun({
      owner: LOCAL_OWNER,
      pipelineId: "docs-only",
      taskYaml: "id: t\ngoal: g\n",
    });

    await seedTwoAttempts(store, run.runId, "build");

    const attempt1 = await store.getStageExecution(LOCAL_OWNER, run.runId, "build", 1);
    expect(attempt1.envelope?.summary).toBe("fail");
    expect(attempt1.status).toBe("failed");

    const attempt2 = await store.getStageExecution(LOCAL_OWNER, run.runId, "build", 2);
    expect(attempt2.envelope?.summary).toBe("ok");
  });

  it("countStageAttempts and getLatestStageExecution", async () => {
    const root = await mkdtemp(path.join(tmpdir(), `sf-exec-count-${kind}-`));
    const store = createRunStore({ rootDir: root, kind });
    const run = await store.createRun({
      owner: LOCAL_OWNER,
      pipelineId: "docs-only",
      taskYaml: "id: t\ngoal: g\n",
    });

    await seedTwoAttempts(store, run.runId, "build");

    expect(await store.countStageAttempts(LOCAL_OWNER, run.runId, "build")).toBe(2);
    const latest = await store.getLatestStageExecution(LOCAL_OWNER, run.runId, "build");
    expect(latest?.attempt).toBe(2);
    expect(latest?.status).toBe("succeeded");
  });

  it("getStageExecution throws for missing attempt", async () => {
    const root = await mkdtemp(path.join(tmpdir(), `sf-exec-miss-${kind}-`));
    const store = createRunStore({ rootDir: root, kind });
    const run = await store.createRun({
      owner: LOCAL_OWNER,
      pipelineId: "docs-only",
      taskYaml: "id: t\ngoal: g\n",
    });

    await expect(
      store.getStageExecution(LOCAL_OWNER, run.runId, "build", 1),
    ).rejects.toThrow(/not found/);
  });

  it("readEnvelope(attempt) returns that execution envelope; omit is latest", async () => {
    const root = await mkdtemp(path.join(tmpdir(), `sf-exec-env-att-${kind}-`));
    const store = createRunStore({ rootDir: root, kind });
    const run = await store.createRun({
      owner: LOCAL_OWNER,
      pipelineId: "docs-only",
      taskYaml: "id: t\ngoal: g\n",
    });

    await seedTwoAttempts(store, run.runId, "build");

    await expect(store.readEnvelope(LOCAL_OWNER, run.runId, "build", 1)).resolves.toEqual({
      status: "failure",
      summary: "fail",
      artifacts: [],
    });
    await expect(store.readEnvelope(LOCAL_OWNER, run.runId, "build")).resolves.toEqual({
      status: "success",
      summary: "ok",
      artifacts: [],
    });
  });

  it("readEnvelope(attempt) rejects when the execution is missing", async () => {
    const root = await mkdtemp(path.join(tmpdir(), `sf-exec-env-miss-${kind}-`));
    const store = createRunStore({ rootDir: root, kind });
    const run = await store.createRun({
      owner: LOCAL_OWNER,
      pipelineId: "docs-only",
      taskYaml: "id: t\ngoal: g\n",
    });

    await seedTwoAttempts(store, run.runId, "build");

    await expect(store.readEnvelope(LOCAL_OWNER, run.runId, "build", 99)).rejects.toThrow(
      /not found/,
    );
  });

  it("readEnvelope(attempt) rejects a null execution envelope instead of stages fallback", async () => {
    const root = await mkdtemp(path.join(tmpdir(), `sf-exec-env-null-${kind}-`));
    const store = createRunStore({ rootDir: root, kind });
    const run = await store.createRun({
      owner: LOCAL_OWNER,
      pipelineId: "docs-only",
      taskYaml: "id: t\ngoal: g\n",
    });

    await store.createStageExecution(LOCAL_OWNER, run.runId, "build");
    await store.writeEnvelope(
      LOCAL_OWNER,
      run.runId,
      "build",
      { status: "success", summary: "latest-stages", artifacts: [] },
      { attempt: 1 },
    );
    await store.createStageExecution(LOCAL_OWNER, run.runId, "build");

    await expect(store.readEnvelope(LOCAL_OWNER, run.runId, "build", 2)).rejects.toThrow(
      `Envelope not found: ${run.runId}/build`,
    );
    await expect(store.readEnvelope(LOCAL_OWNER, run.runId, "build")).resolves.toEqual({
      status: "success",
      summary: "latest-stages",
      artifacts: [],
    });
  });

  it("listStageEvents filters by attempt", async () => {
    const root = await mkdtemp(path.join(tmpdir(), `sf-exec-events-${kind}-`));
    const store = createRunStore({ rootDir: root, kind });
    const run = await store.createRun({
      owner: LOCAL_OWNER,
      pipelineId: "docs-only",
      taskYaml: "id: t\ngoal: g\n",
    });

    await seedTwoAttempts(store, run.runId, "build");

    const attempt1Events = await store.listStageEvents(LOCAL_OWNER, run.runId, "build", 1);
    const attempt2Events = await store.listStageEvents(LOCAL_OWNER, run.runId, "build", 2);

    expect(attempt1Events.some((e) => e.event === "failed")).toBe(true);
    expect(attempt1Events.some((e) => e.event === "succeeded")).toBe(false);
    expect(attempt2Events.some((e) => e.event === "succeeded")).toBe(true);
    expect(attempt2Events.some((e) => e.event === "failed")).toBe(false);
  });

  it("persists verification evidence independently for each attempt", async () => {
    const root = await mkdtemp(path.join(tmpdir(), `sf-exec-verification-${kind}-`));
    const store = createRunStore({ rootDir: root, kind });
    const run = await store.createRun({
      owner: LOCAL_OWNER,
      pipelineId: "docs-only",
      taskYaml: "id: t\\ngoal: g\\n",
    });

    await store.createStageExecution(LOCAL_OWNER, run.runId, "build");
    await store.upsertVerificationCheckResult(LOCAL_OWNER, run.runId, "build", {
      check_id: "unit-tests",
      check_type: "command",
      status: "running",
      started_at: "2026-09-03T10:00:00.000Z",
    });
    await store.upsertVerificationCheckResult(LOCAL_OWNER, run.runId, "build", {
      check_id: "unit-tests",
      check_type: "command",
      status: "failed",
      finished_at: "2026-09-03T10:00:02.000Z",
      evidence: { exit_code: 1, stderr: "expected true to be false" },
    });

    await store.createStageExecution(LOCAL_OWNER, run.runId, "build");
    await store.upsertVerificationCheckResult(LOCAL_OWNER, run.runId, "build", {
      check_id: "unit-tests",
      check_type: "command",
      status: "passed",
      started_at: "2026-09-03T10:01:00.000Z",
      finished_at: "2026-09-03T10:01:01.000Z",
      evidence: { exit_code: 0, stdout: "all tests passed" },
    }, { attempt: 2 });

    await expect(
      store.listVerificationCheckResults(LOCAL_OWNER, run.runId, "build", 1),
    ).resolves.toEqual([
      {
        run_id: run.runId,
        stage_id: "build",
        attempt: 1,
        check_id: "unit-tests",
        check_type: "command",
        status: "failed",
        started_at: "2026-09-03T10:00:00.000Z",
        finished_at: "2026-09-03T10:00:02.000Z",
        evidence: { exit_code: 1, stderr: "expected true to be false" },
      },
    ]);
    await expect(
      store.listVerificationCheckResults(LOCAL_OWNER, run.runId, "build", 2),
    ).resolves.toEqual([
      {
        run_id: run.runId,
        stage_id: "build",
        attempt: 2,
        check_id: "unit-tests",
        check_type: "command",
        status: "passed",
        started_at: "2026-09-03T10:01:00.000Z",
        finished_at: "2026-09-03T10:01:01.000Z",
        evidence: { exit_code: 0, stdout: "all tests passed" },
      },
    ]);
    await expect(
      store.listVerificationCheckResults(LOCAL_OWNER, run.runId, "build"),
    ).resolves.toHaveLength(2);
  });

  it("rejects verification evidence for an execution that does not exist", async () => {
    const root = await mkdtemp(path.join(tmpdir(), `sf-exec-verification-missing-${kind}-`));
    const store = createRunStore({ rootDir: root, kind });
    const run = await store.createRun({
      owner: LOCAL_OWNER,
      pipelineId: "docs-only",
      taskYaml: "id: t\\ngoal: g\\n",
    });

    await expect(
      store.upsertVerificationCheckResult(LOCAL_OWNER, run.runId, "build", {
        check_id: "unit-tests",
        check_type: "command",
        status: "passed",
      }),
    ).rejects.toThrow(/Stage execution not found/);
  });

  it("attempt workspace dirs exist after ensureAttemptWorkspace", async () => {
    const root = await mkdtemp(path.join(tmpdir(), `sf-exec-ws-${kind}-`));
    const store = createRunStore({ rootDir: root, kind });
    const run = await store.createRun({
      owner: LOCAL_OWNER,
      pipelineId: "docs-only",
      taskYaml: "id: t\ngoal: g\n",
    });

    await store.createStageExecution(LOCAL_OWNER, run.runId, "build");
    await store.ensureAttemptWorkspace(LOCAL_OWNER, run.runId, "build", 1);

    const ws = store.getWorkspaceDir(run.runId);
    await expect(access(attemptArtifactsDir(ws, "build", 1))).resolves.toBeUndefined();
    await expect(access(attemptAgentDir(ws, "build", 1))).resolves.toBeUndefined();
    await expect(
      access(path.join(ws, "stages", "build", ".pi-agent")),
    ).rejects.toThrow();
    expect(attemptLogPath(ws, "build", 1)).toContain(
      path.join("stages", "build", "attempts", "1", "log.jsonl"),
    );

    await store.createStageExecution(LOCAL_OWNER, run.runId, "build");
    await store.ensureAttemptWorkspace(LOCAL_OWNER, run.runId, "build", 2);

    await expect(access(attemptArtifactsDir(ws, "build", 2))).resolves.toBeUndefined();
    expect(attemptWorkspaceDir(ws, "build", 2)).toContain(
      path.join("stages", "build", "attempts", "2"),
    );
  });

  it("updatePipelineDag round-trips stage_ids through readRunMeta", async () => {
    const root = await mkdtemp(path.join(tmpdir(), `sf-exec-dag-${kind}-`));
    const store = createRunStore({ rootDir: root, kind });
    const frozen = linearCompatDagSnapshot(["detect", "author-diagrams", "collect"]);
    const run = await store.createRun({
      owner: LOCAL_OWNER,
      pipelineId: "docs-only",
      taskYaml: "id: t\ngoal: g\n",
      pipelineDag: frozen,
    });
    const stageIds = ["detect", "author-diagrams~1", "author-diagrams~2", "collect"];
    await store.updatePipelineDag(LOCAL_OWNER, run.runId, { ...frozen, stage_ids: stageIds });
    const meta = await store.readRunMeta(LOCAL_OWNER, run.runId);
    expect(meta.pipeline_dag?.stage_ids).toEqual(stageIds);
  });

  it("AE4: readRun for retried stage returns latest-attempt envelope", async () => {
    const root = await mkdtemp(path.join(tmpdir(), `sf-exec-ae4-${kind}-`));
    const store = createRunStore({ rootDir: root, kind });
    const run = await store.createRun({
      owner: LOCAL_OWNER,
      pipelineId: "docs-only",
      taskYaml: "id: t\ngoal: g\n",
    });

    await seedTwoAttempts(store, run.runId, "build");

    const detail = await store.readRun(LOCAL_OWNER, run.runId);
    const build = detail.stages.find((s) => s.stage_id === "build");
    expect(build?.attempt_count).toBe(2);
    expect(build?.status).toBe("succeeded");
    expect(build?.envelope?.summary).toBe("ok");
  });

  it("AE3: legacy append without attempt keeps readRun behavior", async () => {
    const root = await mkdtemp(path.join(tmpdir(), `sf-exec-legacy-${kind}-`));
    const store = createRunStore({ rootDir: root, kind });
    const run = await store.createRun({
      owner: LOCAL_OWNER,
      pipelineId: "docs-only",
      taskYaml: "id: t\ngoal: g\n",
      taskId: "t",
    });

    await store.appendStageEvent(LOCAL_OWNER, run.runId, "clarify", { event: "started" });
    await store.createStageExecution(LOCAL_OWNER, run.runId, "clarify");
    await store.writeEnvelope(LOCAL_OWNER, run.runId, "clarify", {
      status: "success",
      summary: "ok",
      artifacts: [],
    });
    await store.appendStageEvent(LOCAL_OWNER, run.runId, "clarify", { event: "succeeded" });
    await store.updateRunStatus(LOCAL_OWNER, run.runId, "succeeded");

    const detail = await store.readRun(LOCAL_OWNER, run.runId);
    expect(detail.status).toBe("succeeded");
    expect(detail.stages).toHaveLength(1);
    expect(detail.stages[0]?.status).toBe("succeeded");
    expect(detail.stages[0]?.envelope?.summary).toBe("ok");
  });

  it("persists cost_usd/usage and aggregates them into readRun", async () => {
    const root = await mkdtemp(path.join(tmpdir(), `sf-exec-cost-${kind}-`));
    const store = createRunStore({ rootDir: root, kind });
    const run = await store.createRun({
      owner: LOCAL_OWNER,
      pipelineId: "docs-only",
      taskYaml: "id: t\ngoal: g\n",
    });
    const usage: StageUsage = {
      costUsd: 0.0123,
      models: { "claude-opus-4-7": {
        inputTokens: 100,
        outputTokens: 50,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
        costUsd: 0.0123,
      } },
    };

    await store.createStageExecution(LOCAL_OWNER, run.runId, "build");
    await store.appendStageEvent(LOCAL_OWNER, run.runId, "build", { event: "started" }, { attempt: 1 });
    await store.appendStageEvent(LOCAL_OWNER, run.runId, "build", { event: "succeeded" }, { attempt: 1 });
    await store.updateStageExecution(LOCAL_OWNER, run.runId, "build", 1, {
      status: "succeeded",
      cost_usd: usage.costUsd,
      usage,
    });

    const execution = await store.getStageExecution(LOCAL_OWNER, run.runId, "build", 1);
    expect(execution.cost_usd).toBe(0.0123);
    expect(execution.usage).toEqual(usage);

    const detail = await store.readRun(LOCAL_OWNER, run.runId);
    const build = detail.stages.find((s) => s.stage_id === "build");
    expect(build?.cost_usd).toBe(0.0123);
    expect(detail.total_cost_usd).toBe(0.0123);
  });

  it("sums cost across retried attempts into the stage and run totals", async () => {
    const root = await mkdtemp(path.join(tmpdir(), `sf-exec-cost-sum-${kind}-`));
    const store = createRunStore({ rootDir: root, kind });
    const run = await store.createRun({
      owner: LOCAL_OWNER,
      pipelineId: "docs-only",
      taskYaml: "id: t\ngoal: g\n",
    });

    await store.createStageExecution(LOCAL_OWNER, run.runId, "build");
    await store.appendStageEvent(LOCAL_OWNER, run.runId, "build", { event: "started" }, { attempt: 1 });
    await store.appendStageEvent(LOCAL_OWNER, run.runId, "build", { event: "failed", reason: "x" }, { attempt: 1 });
    await store.updateStageExecution(LOCAL_OWNER, run.runId, "build", 1, {
      status: "failed",
      cost_usd: 0.01,
    });
    await store.createStageExecution(LOCAL_OWNER, run.runId, "build");
    await store.appendStageEvent(LOCAL_OWNER, run.runId, "build", { event: "started" }, { attempt: 2 });
    await store.appendStageEvent(LOCAL_OWNER, run.runId, "build", { event: "succeeded" }, { attempt: 2 });
    await store.updateStageExecution(LOCAL_OWNER, run.runId, "build", 2, {
      status: "succeeded",
      cost_usd: 0.02,
    });

    const detail = await store.readRun(LOCAL_OWNER, run.runId);
    const build = detail.stages.find((s) => s.stage_id === "build");
    expect(build?.cost_usd).toBeCloseTo(0.03, 10);
    expect(detail.total_cost_usd).toBeCloseTo(0.03, 10);
    expect(build?.usage).toBeUndefined();
  });

  it("merges usage across retried attempts per model", async () => {
    const root = await mkdtemp(path.join(tmpdir(), `sf-exec-usage-sum-${kind}-`));
    const store = createRunStore({ rootDir: root, kind });
    const run = await store.createRun({
      owner: LOCAL_OWNER,
      pipelineId: "docs-only",
      taskYaml: "id: t\ngoal: g\n",
    });
    const breakdown = (input: number, output: number, cost: number) => ({
      inputTokens: input,
      outputTokens: output,
      cacheReadInputTokens: 10,
      cacheCreationInputTokens: 5,
      costUsd: cost,
    });

    await store.createStageExecution(LOCAL_OWNER, run.runId, "build");
    await store.appendStageEvent(LOCAL_OWNER, run.runId, "build", { event: "started" }, { attempt: 1 });
    await store.appendStageEvent(LOCAL_OWNER, run.runId, "build", { event: "failed", reason: "x" }, { attempt: 1 });
    await store.updateStageExecution(LOCAL_OWNER, run.runId, "build", 1, {
      status: "failed",
      cost_usd: 0.01,
      usage: { costUsd: 0.01, models: { "anthropic/sonnet": breakdown(100, 20, 0.01) } },
    });
    await store.createStageExecution(LOCAL_OWNER, run.runId, "build");
    await store.appendStageEvent(LOCAL_OWNER, run.runId, "build", { event: "started" }, { attempt: 2 });
    await store.appendStageEvent(LOCAL_OWNER, run.runId, "build", { event: "succeeded" }, { attempt: 2 });
    await store.updateStageExecution(LOCAL_OWNER, run.runId, "build", 2, {
      status: "succeeded",
      cost_usd: 0.03,
      usage: {
        costUsd: 0.03,
        models: {
          "anthropic/sonnet": breakdown(200, 40, 0.02),
          "openai/gpt": breakdown(1, 1, 0.01),
        },
      },
    });

    const detail = await store.readRun(LOCAL_OWNER, run.runId);
    const build = detail.stages.find((s) => s.stage_id === "build");
    expect(build?.usage?.costUsd).toBeCloseTo(0.04, 10);
    expect(build?.usage?.models["anthropic/sonnet"]).toMatchObject({
      inputTokens: 300,
      outputTokens: 60,
      cacheReadInputTokens: 20,
      cacheCreationInputTokens: 10,
    });
    expect(build?.usage?.models["anthropic/sonnet"]?.costUsd).toBeCloseTo(0.03, 10);
    expect(build?.usage?.models["openai/gpt"]?.inputTokens).toBe(1);
  });

  it("omits cost_usd/total_cost_usd when no attempt reported usage", async () => {
    const root = await mkdtemp(path.join(tmpdir(), `sf-exec-cost-none-${kind}-`));
    const store = createRunStore({ rootDir: root, kind });
    const run = await store.createRun({
      owner: LOCAL_OWNER,
      pipelineId: "docs-only",
      taskYaml: "id: t\ngoal: g\n",
    });

    await seedTwoAttempts(store, run.runId, "build");

    const detail = await store.readRun(LOCAL_OWNER, run.runId);
    const build = detail.stages.find((s) => s.stage_id === "build");
    expect(build?.cost_usd).toBeUndefined();
    expect(detail.total_cost_usd).toBeUndefined();
  });
});

describe("stage executions (sqlite import)", () => {
  it("writeEnvelope requires a pre-existing execution row", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-exec-write-req-"));
    const store = createRunStore({ rootDir: root, kind: "sqlite" });
    const run = await store.createRun({
      owner: LOCAL_OWNER,
      pipelineId: "docs-only",
      taskYaml: "id: t\ngoal: g\n",
    });

    await expect(
      store.writeEnvelope(LOCAL_OWNER, run.runId, "clarify", {
        status: "success",
        summary: "ok",
        artifacts: [],
      }),
    ).rejects.toThrow(/not found/);
  });

  it("writeEnvelope persists envelope on execution row without disk file", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-exec-write-sqlite-"));
    const store = createRunStore({ rootDir: root, kind: "sqlite" });
    const run = await store.createRun({
      owner: LOCAL_OWNER,
      pipelineId: "docs-only",
      taskYaml: "id: t\ngoal: g\n",
    });

    await store.createStageExecution(LOCAL_OWNER, run.runId, "clarify");
    await store.writeEnvelope(LOCAL_OWNER, run.runId, "clarify", {
      status: "success",
      summary: "sqlite-only",
      artifacts: [],
    });

    const execution = await store.getStageExecution(LOCAL_OWNER, run.runId, "clarify", 1);
    expect(execution.envelope?.summary).toBe("sqlite-only");

    const workspaceDir = store.getWorkspaceDir(run.runId);
    await expect(
      access(attemptEnvelopePath(workspaceDir, "clarify", 1)),
    ).rejects.toThrow();
  });

  it("readRun ignores stale stages.envelope_json when execution rows exist", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-exec-stale-env-"));
    const store = createRunStore({ rootDir: root, kind: "sqlite" });
    const run = await store.createRun({
      owner: LOCAL_OWNER,
      pipelineId: "docs-only",
      taskYaml: "id: t\ngoal: g\n",
    });

    await seedTwoAttempts(store, run.runId, "build");
    await store.writeEnvelope(LOCAL_OWNER, run.runId, "build", {
      status: "failure",
      summary: "stale",
      artifacts: [],
    });

    const detail = await store.readRun(LOCAL_OWNER, run.runId);
    const build = detail.stages.find((s) => s.stage_id === "build");
    expect(build?.envelope?.summary).toBe("ok");
    expect(build?.attempt_count).toBe(2);
  });

  it("disk import creates attempt 1 execution rows", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-exec-import-"));
    const checkout = await mkdtemp(path.join(tmpdir(), "sf-checkout-"));
    const runId = "legacy-disk-run";
    await plantDiskEraRun(root, {
      runId,
      pipelineId: "docs-only",
      taskYaml: "id: legacy\ngoal: migrate me\n",
      taskId: "legacy",
      checkoutRoot: checkout,
      status: "succeeded",
      stageId: "clarify",
      events: [{ event: "started" }, { event: "succeeded" }],
      envelope: {
        status: "success",
        summary: "from disk",
        artifacts: [],
      },
    });

    const sqlite = createRunStore({ rootDir: root, kind: "sqlite" });
    if (sqlite instanceof SqliteRunStore) {
      await sqlite.ready();
    }

    const executions = await sqlite.listStageExecutions(LOCAL_OWNER, runId, "clarify");
    expect(executions).toHaveLength(1);
    expect(executions[0]?.attempt).toBe(1);
    expect(executions[0]?.status).toBe("succeeded");
    expect(executions[0]?.envelope?.summary).toBe("from disk");
  });

  it("migrates a pre-existing db missing cost_usd/usage_json columns", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-exec-migrate-cost-"));
    const dbPath = path.join(root, "state.db");
    const raw = new Database(dbPath);
    raw.exec(`
CREATE TABLE runs (
  run_id TEXT PRIMARY KEY,
  pipeline_id TEXT NOT NULL,
  task_id TEXT,
  task_yaml TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE stage_executions (
  run_id TEXT NOT NULL,
  stage_id TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  status TEXT NOT NULL,
  verification_outcome TEXT NOT NULL DEFAULT 'not_run',
  started_at TEXT,
  finished_at TEXT,
  envelope_json TEXT,
  PRIMARY KEY (run_id, stage_id, attempt)
);
`);
    raw.close();

    const store = new SqliteRunStore(root);
    await store.ready();
    const cols = new Database(dbPath)
      .prepare(`PRAGMA table_info(stage_executions)`)
      .all() as { name: string }[];
    expect(cols.some((c) => c.name === "cost_usd")).toBe(true);
    expect(cols.some((c) => c.name === "usage_json")).toBe(true);

    const run = await store.createRun({
      owner: LOCAL_OWNER,
      pipelineId: "docs-only",
      taskYaml: "id: t\ngoal: g\n",
    });
    const execution = await store.createStageExecution(LOCAL_OWNER, run.runId, "build");
    expect(execution.cost_usd).toBeUndefined();
  });
});
