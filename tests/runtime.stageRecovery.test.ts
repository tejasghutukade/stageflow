import { describe, expect, it, vi } from "vitest";
import { pipelinePath, catalogLocators, SAMPLE_TASK } from "./helpers/fixturePaths.js";
import { okEnvelope, failEnvelope } from "./helpers/envelopes.js";
import { waitFor } from "./helpers/waitFor.js";
import { withEnv } from "./helpers/withEnv.js";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fakeHitlResumePath, scriptedFakeAgent } from "../src/agent/fakeAgent.js";
import {
  createCompletedOnlyStageHandle,
  type StagePort,
  type StageRunInput,
} from "../src/agent/port.js";
import { createRunStore } from "../src/runstore/createStore.js";
import { stageStatusFromEvents } from "../src/runstore/port.js";
import { RunManager } from "../src/runtime/runManager.js";
import { buildStageRoots } from "../src/runtime/stageRoots.js";
import { StageProcessLauncher } from "../src/runtime/stageProcessLauncher.js";
import {
  markStageInterrupted,
  OPERATOR_CANCEL_REASON,
  syncRunStatusFromStages,
} from "../src/runtime/stageRecovery.js";
import { attemptContext } from "../src/runtime/stageAttemptContext.js";
import { deriveExecutionPatchFromEvent } from "../src/runstore/stageExecution.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";

const fixtures = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "fixtures",
);

const successEnvelope = {
  status: "success" as const,
  summary: "done",
  artifacts: [] as string[],
  payload: {},
};

const STARTUP_RECONCILE_REASON = "orphaned_no_worker";

const OPERATOR_ABANDON_REASON =
  "process_interrupted: operator abandoned stage";

function hangingStageHandle() {
  return {
    async next() {
      await new Promise<void>(() => {});
      throw new Error("unreachable");
    },
    async close() {},
  };
}

function parallelFanoutStuckDesignAgent(
  retryBehaviors: {
    design: Parameters<typeof scriptedFakeAgent>[0];
    impl: Parameters<typeof scriptedFakeAgent>[0];
  },
  options?: { holdDesignRetry?: Promise<void> },
): StagePort & { openCounts: Map<string, number> } {
  const clarifyAgent = scriptedFakeAgent([
    { type: "emit", envelope: okEnvelope("clarify-ok") },
  ]);
  const designRetryAgent = scriptedFakeAgent(retryBehaviors.design);
  const implAgent = scriptedFakeAgent([
    { type: "emit", envelope: failEnvelope("impl-fail") },
    ...retryBehaviors.impl,
  ]);
  const joinAgent = scriptedFakeAgent([
    { type: "emit", envelope: okEnvelope("join-ok") },
  ]);
  const openCounts = new Map<string, number>();
  let designOpens = 0;

  return {
    openCounts,
    openStage(input: StageRunInput) {
      const stageId = input.stage.id;
      openCounts.set(stageId, (openCounts.get(stageId) ?? 0) + 1);

      if (stageId === "clarify") {
        return clarifyAgent.openStage(input);
      }
      if (stageId === "design-doc") {
        designOpens += 1;
        if (designOpens === 1) {
          return hangingStageHandle();
        }
        const handle = designRetryAgent.openStage(input);
        const hold = options?.holdDesignRetry;
        if (hold) {
          const baseNext = handle.next.bind(handle);
          handle.next = async () => {
            const event = await baseNext();
            if (event.status !== "waiting_for_input") {
              await hold;
            }
            return event;
          };
        }
        return handle;
      }
      if (stageId === "implementation-plan") {
        return implAgent.openStage(input);
      }
      if (stageId === "join-doc") {
        return joinAgent.openStage(input);
      }
      throw new Error(`unknown stage ${stageId}`);
    },
    async runStage(input) {
      const handle = this.openStage(input);
      const event = await handle.next();
      await handle.close();
      if (event.status === "waiting_for_input") {
        return { ok: false, reason: "unexpected wait" };
      }
      return event.result;
    },
  };
}

function agentWithHangingFirstDesign(retryBehaviors: Parameters<
  typeof scriptedFakeAgent
>[0]): StagePort {
  const clarifyAgent = scriptedFakeAgent([
    { type: "emit", envelope: okEnvelope("clarify-ok") },
  ]);
  const retryAgent = scriptedFakeAgent(retryBehaviors);
  let designOpens = 0;
  return {
    openStage(input: StageRunInput) {
      if (input.stage.id === "clarify") {
        return clarifyAgent.openStage(input);
      }
      if (input.stage.id === "design-doc") {
        designOpens += 1;
        if (designOpens === 1) {
          return hangingStageHandle();
        }
        return retryAgent.openStage(input);
      }
      return retryAgent.openStage(input);
    },
    async runStage(input) {
      const handle = this.openStage(input);
      const event = await handle.next();
      await handle.close();
      if (event.status === "waiting_for_input") {
        return { ok: false, reason: "unexpected wait" };
      }
      return event.result;
    },
  };
}

function reconcileAgent() {
  return scriptedFakeAgent([
    { type: "emit", envelope: successEnvelope },
  ]);
}

describe("runtime stage recovery", () => {
  it("markStageInterrupted interrupted appends interrupted event and leaves execution finished_at unset", async () => {
    const root = await mkdtemp(path.join(tmpdir(), `sf-recovery-exec-`));
    const store = createRunStore({ rootDir: root });
    const run = await store.createRun({
      owner: LOCAL_OWNER,
      pipelineId: "docs-only",
      taskYaml: "id: t\ngoal: g\n",
    });

    await store.createStageExecution(LOCAL_OWNER, run.runId, "build");
    await store.appendStageEvent(
      LOCAL_OWNER,
      run.runId,
      "build",
      { event: "started" },
      { attempt: 1 },
    );
    await markStageInterrupted({
      owner: LOCAL_OWNER,
      store,
      runId: run.runId,
      stageId: "build",
      reason: STARTUP_RECONCILE_REASON,
      status: "interrupted",
    });

    const events = await store.listStageEvents(LOCAL_OWNER, run.runId, "build", 1);
    expect(stageStatusFromEvents(events)).toBe("interrupted");
    expect(events.at(-1)).toMatchObject({
      event: "interrupted",
      reason: STARTUP_RECONCILE_REASON,
    });
    const execution = await store.getStageExecution(LOCAL_OWNER, run.runId, "build", 1);
    expect(execution.status).toBe("interrupted");
    expect(execution.finished_at).toBeUndefined();
    expect(execution.attempt).toBe(1);
  });

  it("markStageInterrupted with failed still sets finished_at", async () => {
    const root = await mkdtemp(
      path.join(tmpdir(), `sf-recovery-exec-failed-`),
    );
    const store = createRunStore({ rootDir: root });
    const run = await store.createRun({
      owner: LOCAL_OWNER,
      pipelineId: "docs-only",
      taskYaml: "id: t\ngoal: g\n",
    });

    await store.createStageExecution(LOCAL_OWNER, run.runId, "build");
    await store.appendStageEvent(
      LOCAL_OWNER,
      run.runId,
      "build",
      { event: "started" },
      { attempt: 1 },
    );
    await markStageInterrupted({
      owner: LOCAL_OWNER,
      store,
      runId: run.runId,
      stageId: "build",
      reason: OPERATOR_ABANDON_REASON,
      status: "failed",
    });

    const execution = await store.getStageExecution(LOCAL_OWNER, run.runId, "build", 1);
    expect(execution.status).toBe("failed");
    expect(execution.finished_at).toBeDefined();
  });

  it.each([
    {
      name: "keeps run running when stage is interrupted",
      reason: STARTUP_RECONCILE_REASON,
      stageStatus: "interrupted" as const,
      runBefore: "running" as const,
      runAfter: "running",
    },
    {
      name: "sets run failed when stage failed via mark helper",
      reason: OPERATOR_ABANDON_REASON,
      stageStatus: "failed" as const,
      runBefore: "running" as const,
      runAfter: "failed",
    },
  ])(
    "syncRunStatusFromStages $name",
    async ({ reason, stageStatus, runBefore, runAfter }) => {
      const root = await mkdtemp(path.join(tmpdir(), `sf-recovery-sync-`));
      const store = createRunStore({ rootDir: root });
      const run = await store.createRun({
        owner: LOCAL_OWNER,
        pipelineId: "docs-only",
        taskYaml: "id: t\ngoal: g\n",
      });

      await store.appendStageEvent(LOCAL_OWNER, run.runId, "build", { event: "started" });
      await markStageInterrupted({
        owner: LOCAL_OWNER,
        store,
        runId: run.runId,
        stageId: "build",
        reason,
        status: stageStatus,
      });
      await store.updateRunStatus(LOCAL_OWNER, run.runId, runBefore);

      await syncRunStatusFromStages(store, LOCAL_OWNER, run.runId);

      expect((await store.readRunMeta(LOCAL_OWNER, run.runId)).status).toBe(runAfter);
      expect((await store.readRun(LOCAL_OWNER, run.runId)).status).toBe(runAfter);
    },
  );

  it("syncRunStatusFromStages settles mixed retry outcomes to failed run status", async () => {
    const root = await mkdtemp(
      path.join(tmpdir(), `sf-recovery-retry-settle-`),
    );
    const store = createRunStore({ rootDir: root });
    const run = await store.createRun({
      owner: LOCAL_OWNER,
      pipelineId: "parallel-retry-fanout",
      taskYaml: "id: t\ngoal: g\n",
    });

    await store.appendStageEvent(LOCAL_OWNER, run.runId, "clarify", { event: "started" });
    await store.appendStageEvent(LOCAL_OWNER, run.runId, "clarify", { event: "succeeded" });
    await store.appendStageEvent(LOCAL_OWNER, run.runId, "design-doc", { event: "started" });
    await store.appendStageEvent(
      LOCAL_OWNER,
      run.runId,
      "design-doc",
      { event: "failed", reason: "design-fail-2" },
      { attempt: 2 },
    );
    await store.appendStageEvent(
      LOCAL_OWNER,
      run.runId,
      "implementation-plan",
      { event: "started" },
      { attempt: 2 },
    );
    await store.appendStageEvent(
      LOCAL_OWNER,
      run.runId,
      "implementation-plan",
      { event: "succeeded" },
      { attempt: 2 },
    );
    await store.updateRunStatus(LOCAL_OWNER, run.runId, "running");

    await syncRunStatusFromStages(store, LOCAL_OWNER, run.runId);

    const meta = await store.readRunMeta(LOCAL_OWNER, run.runId);
    expect(meta.status).toBe("failed");
    const detail = await store.readRun(LOCAL_OWNER, run.runId);
    expect(detail.status).toBe("failed");
  });

  it("syncRunStatusFromStages does not rewrite a cancelled run", async () => {
    const root = await mkdtemp(
      path.join(tmpdir(), `sf-recovery-cancelled-sync-`),
    );
    const store = createRunStore({ rootDir: root });
    const run = await store.createRun({
      owner: LOCAL_OWNER,
      pipelineId: "docs-only",
      taskYaml: "id: t\ngoal: g\n",
    });

    await store.appendStageEvent(LOCAL_OWNER, run.runId, "build", { event: "started" });
    await markStageInterrupted({
      owner: LOCAL_OWNER,
      store,
      runId: run.runId,
      stageId: "build",
      reason: OPERATOR_CANCEL_REASON,
      status: "failed",
    });
    await store.updateRunStatus(LOCAL_OWNER, run.runId, "cancelled");

    await syncRunStatusFromStages(store, LOCAL_OWNER, run.runId);

    const meta = await store.readRunMeta(LOCAL_OWNER, run.runId);
    expect(meta.status).toBe("cancelled");
    const detail = await store.readRun(LOCAL_OWNER, run.runId);
    expect(detail.status).toBe("cancelled");
  });

  it("deriveExecutionPatchFromEvent interrupted is non-terminal", () => {
    const patch = deriveExecutionPatchFromEvent(
      { event: "interrupted", reason: "orphaned_no_worker" },
      { status: "running", started_at: "2026-01-01T00:00:00.000Z" },
    );
    expect(patch).toEqual({ status: "interrupted" });
    expect(patch.finished_at).toBeUndefined();
  });
});

describe("runtime stage recovery reconcile", () => {
  it("AE1: started without terminal reconciles to interrupted, run stays running", async () => {
    const root = await mkdtemp(
      path.join(tmpdir(), `sf-recovery-ae1-`),
    );
    const store = createRunStore({ rootDir: root });
    const run = await store.createRun({
      owner: LOCAL_OWNER,
      pipelineId: "docs-only",
      taskYaml: "id: t\ngoal: g\n",
    });

    await store.createStageExecution(LOCAL_OWNER, run.runId, "build");
    await store.appendStageEvent(
      LOCAL_OWNER,
      run.runId,
      "build",
      { event: "started" },
      { attempt: 1 },
    );
    await store.updateRunStatus(LOCAL_OWNER, run.runId, "running");

    const manager = new RunManager({
      entryOwner: LOCAL_OWNER,
      agent: reconcileAgent(),
      store,
      cwd: fixtures,
    });
    const result = await manager.reconcileOrphanedStages();

    expect(result.reconciled).toEqual([
      {
        runId: run.runId,
        stageId: "build",
        reason: STARTUP_RECONCILE_REASON,
      },
    ]);

    const detail = await store.readRun(LOCAL_OWNER, run.runId);
    expect(detail.status).toBe("running");
    const build = detail.stages.find((s) => s.stage_id === "build");
    expect(build?.status).toBe("interrupted");
    expect(build?.attempt_count).toBe(1);
    const execution = await store.getStageExecution(LOCAL_OWNER, run.runId, "build", 1);
    expect(execution.status).toBe("interrupted");
    expect(execution.finished_at).toBeUndefined();
  });

  it("auto-resume ignores stale interrupted attempts and does not flip succeeded latest", async () => {
    await withEnv(
      {
        STAGEFLOW_AUTO_RESUME_INTERRUPTED: "1",
        STAGEFLOW_MAX_AUTO_RESUMES: "0",
      },
      async () => {
        const root = await mkdtemp(
          path.join(tmpdir(), `sf-recovery-stale-auto-`),
        );
        const store = createRunStore({ rootDir: root });
        const run = await store.createRun({
          owner: LOCAL_OWNER,
          pipelineId: "docs-only",
          taskYaml: "id: t\ngoal: g\n",
        });

        await store.createStageExecution(LOCAL_OWNER, run.runId, "build");
        await store.appendStageEvent(
          LOCAL_OWNER,
          run.runId,
          "build",
          { event: "started" },
          { attempt: 1 },
        );
        await markStageInterrupted({
          owner: LOCAL_OWNER,
          store,
          runId: run.runId,
          stageId: "build",
          reason: STARTUP_RECONCILE_REASON,
          status: "interrupted",
          attemptCtx: attemptContext(1),
        });
        await store.updateStageExecution(LOCAL_OWNER, run.runId, "build", 1, {
          auto_resume_count: 3,
        });

        const attempt2 = await store.createStageExecution(LOCAL_OWNER, run.runId, "build");
        expect(attempt2.attempt).toBe(2);
        await store.appendStageEvent(
          LOCAL_OWNER,
          run.runId,
          "build",
          { event: "started" },
          { attempt: 2 },
        );
        await store.appendStageEvent(
          LOCAL_OWNER,
          run.runId,
          "build",
          { event: "succeeded" },
          { attempt: 2 },
        );
        await store.updateStageExecution(LOCAL_OWNER, run.runId, "build", 2, {
          status: "succeeded",
        });
        await store.updateRunStatus(LOCAL_OWNER, run.runId, "succeeded");

        const listed = await store.listInterruptedStageExecutions(LOCAL_OWNER);
        expect(listed).toEqual([]);

        const manager = new RunManager({
          entryOwner: LOCAL_OWNER,
          agent: reconcileAgent(),
          store,
          cwd: fixtures,
        });
        const auto = await manager.autoResumeInterruptedStages();
        expect(auto.capped).toEqual([]);
        expect(auto.resumed).toEqual([]);

        const detail = await store.readRun(LOCAL_OWNER, run.runId);
        expect(detail.status).toBe("succeeded");
        expect(detail.stages.find((s) => s.stage_id === "build")?.status).toBe(
          "succeeded",
        );
        const latest = await store.getLatestStageExecution(LOCAL_OWNER, run.runId, "build");
        expect(latest?.attempt).toBe(2);
        expect(latest?.status).toBe("succeeded");
        const events = await store.listStageEvents(LOCAL_OWNER, run.runId, "build", 2);
        expect(events.some((e) => e.event === "interrupted")).toBe(false);
      },
    );
  });

  it("reconcileOrphanedStages on cancelled run terminalizes orphans without rewriting run status", async () => {
    const root = await mkdtemp(
      path.join(tmpdir(), `sf-recovery-cancelled-reconcile-`),
    );
    const store = createRunStore({ rootDir: root });
    const run = await store.createRun({
      owner: LOCAL_OWNER,
      pipelineId: "docs-only",
      taskYaml: "id: t\ngoal: g\n",
    });

    await store.appendStageEvent(LOCAL_OWNER, run.runId, "build", { event: "started" });
    await store.updateRunStatus(LOCAL_OWNER, run.runId, "cancelled");

    const manager = new RunManager({
      entryOwner: LOCAL_OWNER,
      agent: reconcileAgent(),
      store,
      cwd: fixtures,
    });
    const result = await manager.reconcileOrphanedStages();

    expect(result.reconciled).toEqual([
      {
        runId: run.runId,
        stageId: "build",
        reason: OPERATOR_CANCEL_REASON,
      },
    ]);

    const meta = await store.readRunMeta(LOCAL_OWNER, run.runId);
    expect(meta.status).toBe("cancelled");
    const detail = await store.readRun(LOCAL_OWNER, run.runId);
    expect(detail.status).toBe("cancelled");
    const build = detail.stages.find((s) => s.stage_id === "build");
    expect(build?.status).toBe("failed");
    expect(
      build?.events.filter((e) => e.event === "failed").at(-1)?.reason,
    ).toBe(OPERATOR_CANCEL_REASON);
  });

  it("reconcileOrphanedStages skips queued runs entirely", async () => {
    const root = await mkdtemp(
      path.join(tmpdir(), `sf-recovery-queued-reconcile-`),
    );
    const store = createRunStore({ rootDir: root });
    const run = await store.createRun({
      owner: LOCAL_OWNER,
      pipelineId: "docs-only",
      taskYaml: "id: t\ngoal: g\n",
      status: "queued",
    });
    await store.appendStageEvent(LOCAL_OWNER, run.runId, "build", { event: "started" });

    const manager = new RunManager({
      entryOwner: LOCAL_OWNER,
      agent: reconcileAgent(),
      store,
      cwd: fixtures,
    });
    const result = await manager.reconcileOrphanedStages();
    expect(result.reconciled).toEqual([]);

    const meta = await store.readRunMeta(LOCAL_OWNER, run.runId);
    expect(meta.status).toBe("queued");
    const detail = await store.readRun(LOCAL_OWNER, run.runId);
    expect(detail.stages.find((s) => s.stage_id === "build")?.status).toBe(
      "running",
    );
  });

  it("AE2: waiting_for_input stage is not reconciled", async () => {
    const root = await mkdtemp(
      path.join(tmpdir(), `sf-recovery-ae2-`),
    );
    const store = createRunStore({ rootDir: root });
    const run = await store.createRun({
      owner: LOCAL_OWNER,
      pipelineId: "single",
      taskYaml: "id: t\ngoal: g\n",
    });
    const roots = buildStageRoots(run.workspaceDir, "clarify");
    await store.ensureStageWorkspace(LOCAL_OWNER, run.runId, "clarify");
    await store.appendStageEvent(LOCAL_OWNER, run.runId, "clarify", { event: "started" });
    const resumePath = fakeHitlResumePath(roots, "clarify");
    await writeFile(
      resumePath,
      `${JSON.stringify({
        waitRequests: ["need-input"],
        envelope: successEnvelope,
        waitIndex: 1,
      })}\n`,
      "utf8",
    );
    await store.appendStageEvent(LOCAL_OWNER, run.runId, "clarify", {
      event: "waiting_for_input",
    });
    await store.updateRunStatus(LOCAL_OWNER, run.runId, "running");

    const manager = new RunManager({
      entryOwner: LOCAL_OWNER,
      agent: reconcileAgent(),
      store,
      cwd: fixtures,
    });
    const result = await manager.reconcileOrphanedStages();

    expect(result.reconciled).toEqual([]);
    const detail = await store.readRun(LOCAL_OWNER, run.runId);
    expect(
      detail.stages.find((s) => s.stage_id === "clarify")?.status,
    ).toBe("waiting_for_input");
    expect(detail.status).toBe("running");
  });

  it("AE3: parallel sibling succeeded; only running stage interrupted, run stays running", async () => {
    const root = await mkdtemp(
      path.join(tmpdir(), `sf-recovery-ae3-`),
    );
    const store = createRunStore({ rootDir: root });
    const run = await store.createRun({
      owner: LOCAL_OWNER,
      pipelineId: "parallel-after-clarify",
      taskYaml: "id: t\ngoal: g\n",
    });

    await store.appendStageEvent(LOCAL_OWNER, run.runId, "design-doc", { event: "started" });
    await store.appendStageEvent(LOCAL_OWNER, run.runId, "design-doc", {
      event: "succeeded",
    });
    await store.appendStageEvent(LOCAL_OWNER, run.runId, "implementation-plan", {
      event: "started",
    });
    await store.updateRunStatus(LOCAL_OWNER, run.runId, "running");

    const manager = new RunManager({
      entryOwner: LOCAL_OWNER,
      agent: reconcileAgent(),
      store,
      cwd: fixtures,
    });
    const result = await manager.reconcileOrphanedStages();

    expect(result.reconciled).toEqual([
      {
        runId: run.runId,
        stageId: "implementation-plan",
        reason: STARTUP_RECONCILE_REASON,
      },
    ]);

    const detail = await store.readRun(LOCAL_OWNER, run.runId);
    expect(detail.stages.find((s) => s.stage_id === "design-doc")?.status).toBe(
      "succeeded",
    );
    expect(
      detail.stages.find((s) => s.stage_id === "implementation-plan")?.status,
    ).toBe("interrupted");
    expect(detail.status).toBe("running");
  });

  it("attachWaitingStages still works when reconcile follows", async () => {
    const root = await mkdtemp(
      path.join(tmpdir(), `sf-recovery-attach-`),
    );
    const store = createRunStore({ rootDir: root });
    const run = await store.createRun({
      owner: LOCAL_OWNER,
      ...catalogLocators("single"),
      taskYaml: "id: t\ngoal: g\n",
    });
    const roots = buildStageRoots(run.workspaceDir, "clarify");
    await store.ensureStageWorkspace(LOCAL_OWNER, run.runId, "clarify");
    await store.appendStageEvent(LOCAL_OWNER, run.runId, "clarify", { event: "started" });
    const resumePath = fakeHitlResumePath(roots, "clarify");
    await writeFile(
      resumePath,
      `${JSON.stringify({
        waitRequests: ["need-input"],
        envelope: successEnvelope,
        waitIndex: 1,
      })}\n`,
      "utf8",
    );
    await store.appendStageEvent(LOCAL_OWNER, run.runId, "clarify", {
      event: "waiting_for_input",
    });
    await store.updateRunStatus(LOCAL_OWNER, run.runId, "running");

    const manager = new RunManager({
      entryOwner: LOCAL_OWNER,
      agent: scriptedFakeAgent([
        {
          type: "wait_then_emit",
          waitRequests: ["need-input"],
          envelope: successEnvelope,
        },
      ]),
      store,
      cwd: fixtures,
    });
    const attached = await manager.attachWaitingStages();
    await manager.reconcileOrphanedStages();

    expect(attached).toEqual([{ runId: run.runId, stageId: "clarify" }]);

    const stillWaiting = await store.readRun(LOCAL_OWNER, run.runId);
    expect(
      stillWaiting.stages.find((s) => s.stage_id === "clarify")?.status,
    ).toBe("waiting_for_input");
    expect(stillWaiting.status).toBe("running");

    const delivered = await manager.deliverAnswer(
      run.runId,
      "clarify",
      "after-reconcile",
    );
    expect(delivered.ok).toBe(true);

    const done = await store.readRun(LOCAL_OWNER, run.runId);
    expect(done.status).toBe("succeeded");
    expect(done.stages.find((s) => s.stage_id === "clarify")?.status).toBe(
      "succeeded",
    );
  });

  it("AE6: retryStage rejected for waiting_for_input and interrupted stages after reconcile", async () => {
    const root = await mkdtemp(
      path.join(tmpdir(), `sf-recovery-ae6-elig-`),
    );
    const store = createRunStore({ rootDir: root });
    const run = await store.createRun({
      owner: LOCAL_OWNER,
      pipelineId: "parallel-hitl-fork",
      taskYaml: "id: t\ngoal: g\n",
    });

    await store.appendStageEvent(LOCAL_OWNER, run.runId, "clarify", { event: "started" });
    await store.appendStageEvent(LOCAL_OWNER, run.runId, "clarify", { event: "succeeded" });

    const designRoots = buildStageRoots(run.workspaceDir, "design-doc");
    await store.ensureStageWorkspace(LOCAL_OWNER, run.runId, "design-doc");
    await store.appendStageEvent(LOCAL_OWNER, run.runId, "design-doc", { event: "started" });
    await writeFile(
      fakeHitlResumePath(designRoots, "design-doc"),
      `${JSON.stringify({
        waitRequests: ["need-input"],
        envelope: successEnvelope,
        waitIndex: 1,
      })}\n`,
      "utf8",
    );
    await store.appendStageEvent(LOCAL_OWNER, run.runId, "design-doc", {
      event: "waiting_for_input",
    });

    await store.appendStageEvent(LOCAL_OWNER, run.runId, "implementation-plan", {
      event: "started",
    });
    await store.updateRunStatus(LOCAL_OWNER, run.runId, "running");

    const manager = new RunManager({
      entryOwner: LOCAL_OWNER,
      agent: reconcileAgent(),
      store,
      cwd: fixtures,
    });
    await manager.reconcileOrphanedStages();

    const detail = await store.readRun(LOCAL_OWNER, run.runId);
    expect(
      detail.stages.find((s) => s.stage_id === "design-doc")?.status,
    ).toBe("waiting_for_input");
    expect(
      detail.stages.find((s) => s.stage_id === "implementation-plan")?.status,
    ).toBe("interrupted");
    expect(detail.status).toBe("running");

    const retryWaiting = await manager.retryStage(run.runId, "design-doc");
    expect(retryWaiting.ok).toBe(false);
    if (!retryWaiting.ok) {
      expect(retryWaiting.status).toBe(409);
      expect(retryWaiting.reason).toMatch(/waiting for input/i);
    }

    const retryInterrupted = await manager.retryStage(
      run.runId,
      "implementation-plan",
    );
    expect(retryInterrupted.ok).toBe(false);
    if (!retryInterrupted.ok) {
      expect(retryInterrupted.status).toBe(409);
      expect(retryInterrupted.reason).toMatch(/not failed or succeeded/i);
    }
  });
});

describe("runtime stage recovery abandon", () => {
  it("AE4: abandon marks running stage and run failed", async () => {
    const root = await mkdtemp(
      path.join(tmpdir(), `sf-recovery-abandon-ae4-`),
    );
    const store = createRunStore({ rootDir: root });
    const run = await store.createRun({
      owner: LOCAL_OWNER,
      pipelineId: "docs-only",
      taskYaml: "id: t\ngoal: g\n",
    });

    await store.appendStageEvent(LOCAL_OWNER, run.runId, "build", { event: "started" });
    await store.updateRunStatus(LOCAL_OWNER, run.runId, "running");

    const manager = new RunManager({
      entryOwner: LOCAL_OWNER,
      agent: reconcileAgent(),
      store,
      cwd: fixtures,
    });
    const result = await manager.abandonStage(run.runId, "build");

    expect(result).toEqual({
      ok: true,
      runId: run.runId,
      stageId: "build",
    });

    const detail = await store.readRun(LOCAL_OWNER, run.runId);
    expect(detail.status).toBe("failed");
    expect(detail.stages.find((s) => s.stage_id === "build")?.status).toBe(
      "failed",
    );
    const events = await store.listStageEvents(LOCAL_OWNER, run.runId, "build");
    expect(events.some((e) => e.event === "failed")).toBe(true);
    expect(
      events.find((e) => e.event === "failed")?.reason,
    ).toBe(OPERATOR_ABANDON_REASON);
  });

  it("AE5: abandon cancels active stage process when present", async () => {
    const root = await mkdtemp(
      path.join(tmpdir(), `sf-recovery-abandon-ae5-`),
    );
    const store = createRunStore({ rootDir: root });
    const run = await store.createRun({
      owner: LOCAL_OWNER,
      pipelineId: "docs-only",
      taskYaml: "id: t\ngoal: g\n",
    });

    await store.appendStageEvent(LOCAL_OWNER, run.runId, "build", { event: "started" });
    await store.updateRunStatus(LOCAL_OWNER, run.runId, "running");

    const cancelRun = vi.fn().mockResolvedValue(undefined);
    const mockLauncher = {
      getActiveStageProcesses: () => [
        { runId: run.runId, stageId: "build", startedAt: Date.now() },
      ],
      cancelRun,
      launch: vi.fn(),
      activeCount: () => 1,
    } as unknown as StageProcessLauncher;

    const manager = new RunManager({
      entryOwner: LOCAL_OWNER,
      agent: reconcileAgent(),
      store,
      cwd: fixtures,
      executionMode: "process",
      stageProcessLauncher: mockLauncher,
    });
    const result = await manager.abandonStage(run.runId, "build");

    expect(result.ok).toBe(true);
    expect(cancelRun).toHaveBeenCalledWith(run.runId);

    const detail = await store.readRun(LOCAL_OWNER, run.runId);
    expect(detail.stages.find((s) => s.stage_id === "build")?.status).toBe(
      "failed",
    );
  });

  it("abandon stops only that stage when a sibling is still running", async () => {
    const root = await mkdtemp(
      path.join(tmpdir(), "sf-recovery-abandon-sibling-proc-"),
    );
    const store = createRunStore({ rootDir: root });
    const run = await store.createRun({
      owner: LOCAL_OWNER,
      pipelineId: "docs-only",
      taskYaml: "id: t\ngoal: g\n",
    });
    await store.appendStageEvent(LOCAL_OWNER, run.runId, "design-doc", { event: "started" });
    await store.appendStageEvent(LOCAL_OWNER, run.runId, "implementation-plan", {
      event: "started",
    });
    await store.updateRunStatus(LOCAL_OWNER, run.runId, "running");

    const mockWorker = fileURLToPath(
      new URL("./fixtures/mockStageWorker.mjs", import.meta.url),
    );
    const launcher = new StageProcessLauncher({
      maxActiveStageProcesses: 4,
      cliEntry: mockWorker,
      env: { MOCK_DELAY: "60000" },
    });
    const design = launcher.launch({ owner: LOCAL_OWNER, runId: run.runId,
      stageId: "design-doc",
      rootDir: root,
    });
    const impl = launcher.launch({ owner: LOCAL_OWNER, runId: run.runId,
      stageId: "implementation-plan",
      rootDir: root,
    });
    try {
      await vi.waitFor(() => expect(launcher.activeCount()).toBe(2), {
        timeout: 2000,
      });

      const manager = new RunManager({
        entryOwner: LOCAL_OWNER,
        agent: reconcileAgent(),
        store,
        cwd: fixtures,
        executionMode: "process",
        stageProcessLauncher: launcher,
      });
      const result = await manager.abandonStage(run.runId, "design-doc");
      expect(result.ok).toBe(true);
      await expect(design).resolves.toMatchObject({ type: "failed" });
      expect(
        launcher.getActiveStageProcesses().map((entry) => entry.stageId),
      ).toEqual(["implementation-plan"]);

      const detail = await store.readRun(LOCAL_OWNER, run.runId);
      expect(
        detail.stages.find((s) => s.stage_id === "design-doc")?.status,
      ).toBe("failed");
      expect(
        detail.stages.find((s) => s.stage_id === "implementation-plan")?.status,
      ).toBe("running");
    } finally {
      await launcher.cancelRun(run.runId, 100);
      await Promise.allSettled([design, impl]);
    }
  });

  it("returns 409 when stage is not running", async () => {
    const root = await mkdtemp(
      path.join(tmpdir(), `sf-recovery-abandon-409-`),
    );
    const store = createRunStore({ rootDir: root });
    const run = await store.createRun({
      owner: LOCAL_OWNER,
      pipelineId: "docs-only",
      taskYaml: "id: t\ngoal: g\n",
    });

    await store.appendStageEvent(LOCAL_OWNER, run.runId, "build", { event: "started" });
    await store.appendStageEvent(LOCAL_OWNER, run.runId, "build", { event: "failed" });

    const manager = new RunManager({
      entryOwner: LOCAL_OWNER,
      agent: reconcileAgent(),
      store,
      cwd: fixtures,
    });
    const result = await manager.abandonStage(run.runId, "build");

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.status).toBe(409);
    expect(result.reason).toMatch(/not running/i);
  });

  it("returns 409 when stage is waiting_for_input", async () => {
    const root = await mkdtemp(
      path.join(tmpdir(), `sf-recovery-abandon-wait-`),
    );
    const store = createRunStore({ rootDir: root });
    const run = await store.createRun({
      owner: LOCAL_OWNER,
      pipelineId: "single",
      taskYaml: "id: t\ngoal: g\n",
    });
    const roots = buildStageRoots(run.workspaceDir, "clarify");
    await store.ensureStageWorkspace(LOCAL_OWNER, run.runId, "clarify");
    await store.appendStageEvent(LOCAL_OWNER, run.runId, "clarify", { event: "started" });
    const resumePath = fakeHitlResumePath(roots, "clarify");
    await writeFile(
      resumePath,
      `${JSON.stringify({
        waitRequests: ["need-input"],
        envelope: successEnvelope,
        waitIndex: 1,
      })}\n`,
      "utf8",
    );
    await store.appendStageEvent(LOCAL_OWNER, run.runId, "clarify", {
      event: "waiting_for_input",
    });

    const manager = new RunManager({
      entryOwner: LOCAL_OWNER,
      agent: reconcileAgent(),
      store,
      cwd: fixtures,
    });
    const result = await manager.abandonStage(run.runId, "clarify");

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.status).toBe(409);
    expect(result.reason).toMatch(/waiting for input/i);
  });

  it(
    "retryStage succeeds after abandon on stuck running stage",
    async () => {
    const root = await mkdtemp(
      path.join(tmpdir(), `sf-recovery-abandon-retry-`),
    );
    const store = createRunStore({ rootDir: root });
    const agent = agentWithHangingFirstDesign([
      { type: "emit", envelope: okEnvelope("design-ok-retry") },
      { type: "emit", envelope: okEnvelope("plan-ok") },
    ]);
    const manager = new RunManager({
  entryOwner: LOCAL_OWNER, agent, store, cwd: fixtures });

    const started = await manager.startRun({
      owner: LOCAL_OWNER,
      task: SAMPLE_TASK,
      pipeline: pipelinePath("linear-explicit"),
    });
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    await waitFor(async () => {
      const detail = await store.readRun(LOCAL_OWNER, started.runId);
      const design = detail.stages.find((s) => s.stage_id === "design-doc");
      return design?.status === "running";
    });

    const abandoned = await manager.abandonStage(started.runId, "design-doc");
    expect(abandoned.ok).toBe(true);

    await waitFor(async () => {
      const meta = await store.readRunMeta(LOCAL_OWNER, started.runId);
      return meta.status === "failed";
    });

    const retry = await manager.retryStage(started.runId, "design-doc");
    expect(retry.ok).toBe(true);
    if (!retry.ok) return;

    await waitFor(async () => {
      const meta = await store.readRunMeta(LOCAL_OWNER, started.runId);
      return meta.status === "succeeded";
    });

    const detail = await store.readRun(LOCAL_OWNER, started.runId);
    expect(
      detail.stages.find((s) => s.stage_id === "design-doc")?.status,
    ).toBe("succeeded");
    // The run is marked succeeded before the manager lets it go; wait so it does not log after the file ends.
    await waitFor(() => manager.getActiveCount() === 0);
  },
    15000,
  );

  it(
    "AE5: abandon stuck stage then parallel retry on failed siblings",
    async () => {
      const root = await mkdtemp(
        path.join(tmpdir(), `sf-recovery-ae5-par-retry-`),
      );
      const store = createRunStore({ rootDir: root });
      let releaseDesign!: () => void;
      const designGate = new Promise<void>((resolve) => {
        releaseDesign = resolve;
      });
      const agent = parallelFanoutStuckDesignAgent(
        {
          design: [{ type: "emit", envelope: okEnvelope("design-retry") }],
          impl: [{ type: "emit", envelope: okEnvelope("impl-retry") }],
        },
        { holdDesignRetry: designGate },
      );
      const manager = new RunManager({
  entryOwner: LOCAL_OWNER, agent, store, cwd: fixtures });

      const started = await manager.startRun({
        owner: LOCAL_OWNER,
        task: SAMPLE_TASK,
        pipeline: pipelinePath("parallel-retry-fanout"),
      });
      expect(started.ok).toBe(true);
      if (!started.ok) return;

      await waitFor(async () => {
        const detail = await store.readRun(LOCAL_OWNER, started.runId);
        const design = detail.stages.find((s) => s.stage_id === "design-doc");
        const impl = detail.stages.find(
          (s) => s.stage_id === "implementation-plan",
        );
        return design?.status === "running" && impl?.status === "failed";
      });

      const abandoned = await manager.abandonStage(
        started.runId,
        "design-doc",
      );
      expect(abandoned.ok).toBe(true);

      await waitFor(async () => {
        const meta = await store.readRunMeta(LOCAL_OWNER, started.runId);
        return meta.status === "failed";
      });

      const retryDesign = manager.retryStage(started.runId, "design-doc");
      await waitFor(async () => {
        const detail = await store.readRun(LOCAL_OWNER, started.runId);
        return (
          detail.stages.find((s) => s.stage_id === "design-doc")?.status ===
          "running"
        );
      });
      const implResult = await manager.retryStage(
        started.runId,
        "implementation-plan",
      );
      expect(implResult.ok).toBe(true);
      if (!implResult.ok) {
        expect(implResult.reason).not.toMatch(/active orchestration/i);
      }

      releaseDesign();
      const designResult = await retryDesign;
      expect(designResult.ok).toBe(true);

      await waitFor(async () => {
        const meta = await store.readRunMeta(LOCAL_OWNER, started.runId);
        return meta.status === "succeeded";
      });

      const detail = await store.readRun(LOCAL_OWNER, started.runId);
      expect(
        detail.stages.find((s) => s.stage_id === "design-doc")?.status,
      ).toBe("succeeded");
      expect(
        detail.stages.find((s) => s.stage_id === "implementation-plan")
          ?.status,
      ).toBe("succeeded");
      expect(agent.openCounts.get("join-doc")).toBe(1);
    },
    15000,
  );
});

describe("runtime stage recovery abandon parallel interaction", () => {
  it(
    "abandon during parallel retry leaves sibling branch best-effort in-process",
    async () => {
      const root = await mkdtemp(
        path.join(tmpdir(), "sf-recovery-abandon-sibling-"),
      );
      const store = createRunStore({ rootDir: root });
      let releaseDesign!: () => void;
      let releaseImpl!: () => void;
      const designGate = new Promise<void>((resolve) => {
        releaseDesign = resolve;
      });
      const implGate = new Promise<void>((resolve) => {
        releaseImpl = resolve;
      });
      let designOpens = 0;
      let implOpens = 0;

      const agent = {
        openStage(input: StageRunInput) {
          return createCompletedOnlyStageHandle({
            stageId: input.stage.id,
            run: async () => {
              if (input.stage.id === "clarify") {
                return {
                  ok: true as const,
                  envelope: okEnvelope("clarify"),
                };
              }
              if (input.stage.id === "design-doc") {
                designOpens += 1;
                if (designOpens === 1) {
                  return { ok: false as const, reason: "design-fail" };
                }
                await designGate;
                return {
                  ok: true as const,
                  envelope: okEnvelope("design-retry"),
                };
              }
              if (input.stage.id === "implementation-plan") {
                implOpens += 1;
                if (implOpens === 1) {
                  return { ok: false as const, reason: "impl-fail" };
                }
                await implGate;
                return {
                  ok: true as const,
                  envelope: okEnvelope("impl-retry"),
                };
              }
              return {
                ok: true as const,
                envelope: okEnvelope(input.stage.id),
              };
            },
          });
        },
        async runStage(input: StageRunInput) {
          const handle = this.openStage(input);
          const event = await handle.next();
          await handle.close();
          if (event.status === "waiting_for_input") {
            return { ok: false, reason: "unexpected wait" };
          }
          return event.result;
        },
      };

      const manager = new RunManager({
  entryOwner: LOCAL_OWNER, agent, store, cwd: fixtures });
      const started = await manager.startRun({
        owner: LOCAL_OWNER,
        task: SAMPLE_TASK,
        pipeline: pipelinePath("parallel-retry-fanout"),
      });
      expect(started.ok).toBe(true);
      if (!started.ok) return;

      await waitFor(async () => {
        const detail = await store.readRun(LOCAL_OWNER, started.runId);
        const design = detail.stages.find((s) => s.stage_id === "design-doc");
        const impl = detail.stages.find(
          (s) => s.stage_id === "implementation-plan",
        );
        return design?.status === "failed" && impl?.status === "failed";
      });

      const retryDesign = manager.retryStage(started.runId, "design-doc");
      await waitFor(async () => {
        const meta = await store.readRunMeta(LOCAL_OWNER, started.runId);
        return meta.status === "running";
      });
      const retryImpl = manager.retryStage(
        started.runId,
        "implementation-plan",
      );

      await waitFor(async () => designOpens >= 2 && implOpens >= 2);

      const abandoned = await manager.abandonStage(
        started.runId,
        "design-doc",
      );
      expect(abandoned.ok).toBe(true);

      releaseImpl();
      await waitFor(async () => {
        const detail = await store.readRun(LOCAL_OWNER, started.runId);
        return (
          detail.stages.find((s) => s.stage_id === "implementation-plan")
            ?.status === "succeeded"
        );
      });
      const implResult = await retryImpl;
      expect(implResult.ok).toBe(true);

      const designResult = await retryDesign;
      expect(designResult.ok).toBe(true);

      releaseDesign();

      await waitFor(async () => {
        const meta = await store.readRunMeta(LOCAL_OWNER, started.runId);
        return meta.status === "failed";
      });

      const detail = await store.readRun(LOCAL_OWNER, started.runId);
      expect(
        detail.stages.find((s) => s.stage_id === "design-doc")?.status,
      ).toBe("failed");
      expect(
        detail.stages.find((s) => s.stage_id === "implementation-plan")
          ?.status,
      ).toBe("succeeded");
    },
    15000,
  );
});
