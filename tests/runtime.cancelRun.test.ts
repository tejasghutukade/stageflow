import { describe, expect, it, vi } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { scriptedFakeAgent } from "../src/agent/fakeAgent.js";
import { stageKeyedAgent } from "./helpers/stageKeyedAgent.js";
import {
  createCompletedOnlyStageHandle,
  type StagePort,
  type StageRunInput,
} from "../src/agent/port.js";
import { createRunStore } from "../src/runstore/createStore.js";
import { writeTerminalRunStatus } from "../src/runtime/pipelineScheduler.js";
import { RunManager } from "../src/runtime/runManager.js";
import type { StageProcessLauncher } from "../src/runtime/stageProcessLauncher.js";
import { OPERATOR_CANCEL_REASON } from "../src/runtime/stageRecovery.js";
import {
  pipelinePath,
  SAMPLE_TASK,
} from "./helpers/fixturePaths.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import { withEnv } from "./helpers/withEnv.js";

const fixtures = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "fixtures",
);

function hangingAgent(): StagePort {
  return {
    openStage(_input: StageRunInput) {
      return {
        async next() {
          await new Promise<void>(() => {});
          throw new Error("unreachable");
        },
        async close() {},
      };
    },
    async runStage() {
      await new Promise<void>(() => {});
      throw new Error("unreachable");
    },
  };
}

function reconcileAgent(): StagePort {
  return {
    openStage(input) {
      return createCompletedOnlyStageHandle({
        stageId: input.stage.id,
        run: async () => ({
          ok: true as const,
          envelope: {
            status: "success" as const,
            summary: "ok",
            artifacts: [],
            payload: {},
          },
        }),
      });
    },
    async runStage() {
      return {
        ok: true as const,
        envelope: {
          status: "success" as const,
          summary: "ok",
          artifacts: [],
          payload: {},
        },
      };
    },
  };
}

async function waitFor(
  predicate: () => Promise<boolean>,
  timeoutMs = 8000,
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("timeout waiting for condition");
}

describe("runtime cancelRun", () => {
  it("cancels a running run with a live stage", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-cancel-live-"));
    const store = createRunStore({ rootDir: root });
    const manager = new RunManager({
      entryOwner: LOCAL_OWNER,
      agent: hangingAgent(),
      store,
      cwd: fixtures,
    });

    const started = await manager.startRun({
      owner: LOCAL_OWNER,
      task: SAMPLE_TASK,
      pipeline: pipelinePath("single"),
    });
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    await waitFor(async () => {
      const detail = await store.readRun(LOCAL_OWNER, started.runId);
      return detail.stages.some((s) => s.status === "running");
    });

    expect(manager.getActiveRunIds()).toContain(started.runId);

    const result = await manager.cancelRun(started.runId, "operator stop");
    expect(result).toEqual({ ok: true, runId: started.runId });

    const detail = await store.readRun(LOCAL_OWNER, started.runId);
    expect(detail.status).toBe("cancelled");
    expect(detail.cancel_reason).toBe("operator stop");
    const stage = detail.stages.find((s) => s.stage_id === "clarify");
    expect(stage?.status).toBe("failed");
    const events = await store.listStageEvents(LOCAL_OWNER, started.runId, "clarify");
    expect(events.find((e) => e.event === "failed")?.reason).toBe(
      OPERATOR_CANCEL_REASON,
    );
    expect(manager.getActiveRunIds()).not.toContain(started.runId);
  });

  it("signals StageProcessLauncher.cancelRun for live workers", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-cancel-launcher-"));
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

    const result = await manager.cancelRun(run.runId, "kill workers");
    expect(result.ok).toBe(true);
    expect(cancelRun).toHaveBeenCalledWith(run.runId);
  });

  it("cancels a waiting_for_input stage and clears HITL wait", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-cancel-wait-"));
    const store = createRunStore({ rootDir: root });
    const manager = new RunManager({
      entryOwner: LOCAL_OWNER,
      agent: reconcileAgent(),
      store,
      cwd: fixtures,
    });

    const run = await store.createRun({
      owner: LOCAL_OWNER,
      pipelineId: "single",
      taskYaml: "id: t\ngoal: g\n",
    });
    await store.appendStageEvent(LOCAL_OWNER, run.runId, "clarify", { event: "started" });
    await store.appendStageEvent(LOCAL_OWNER, run.runId, "clarify", {
      event: "waiting_for_input",
    });
    await store.updateRunStatus(LOCAL_OWNER, run.runId, "running");

    const prompt = {
      kind: "free_text" as const,
      id: "prompt-1",
      message: "name?",
    };
    const waitPromise = manager
      .getHitlController()
      .enterWait(LOCAL_OWNER, run.runId, "clarify", {
        async next() {
          return {
            status: "completed" as const,
            result: {
              ok: true as const,
              envelope: {
                status: "success" as const,
                summary: "ok",
                artifacts: [],
                payload: {},
              },
            },
          };
        },
        async close() {},
      }, prompt)
      .catch((err: unknown) => err);

    await waitFor(async () =>
      manager.getHitlController().hasLiveWait(run.runId, "clarify"),
    );

    const waiting = await store.readRun(LOCAL_OWNER, run.runId);
    expect(waiting.stages.find((s) => s.stage_id === "clarify")?.pending_prompt?.id).toBe("prompt-1");

    const result = await manager.cancelRun(run.runId, "stop waiting");
    expect(result.ok).toBe(true);

    const cleared = await waitPromise;
    expect(cleared).toBeInstanceOf(Error);
    expect((cleared as Error).message).toMatch(/wait cancelled/i);
    expect(manager.getHitlController().hasLiveWait(run.runId, "clarify")).toBe(
      false,
    );

    const detail = await store.readRun(LOCAL_OWNER, run.runId);
    expect(detail.status).toBe("cancelled");
    expect(detail.stages.find((s) => s.stage_id === "clarify")?.status).toBe(
      "failed",
    );
    expect(detail.stages.find((s) => s.stage_id === "clarify")?.pending_prompt).toBeUndefined();

    const answer = await manager.deliverAnswer(run.runId, "clarify", {
      promptId: "prompt-1",
      kind: "free_text",
      text: "x",
    });
    expect(answer.ok).toBe(false);
    if (answer.ok) return;
    expect(answer.status).toBe(409);
  });

  it("never-started successors of a cancelled gate all end skipped", async () => {
    const prompt = {
      kind: "free_text" as const,
      id: "prompt-1",
      message: "name?",
    };
    for (const pipeline of ["route-if-exclusive", "route-select-one"] as const) {
      for (let i = 0; i < 5; i += 1) {
        const root = await mkdtemp(path.join(tmpdir(), `sf-cancel-skip-${pipeline}-`));
        const store = createRunStore({ rootDir: root });
        const entry = pipeline === "route-if-exclusive" ? "decide" : "clarify";
        const manager = new RunManager({
          entryOwner: LOCAL_OWNER,
          agent: scriptedFakeAgent([
            {
              type: "wait_then_emit",
              waitRequests: [prompt],
              envelope: { status: "success", summary: "ok", artifacts: [], payload: { branch: "branch-a" } },
            },
          ]),
          store,
          cwd: fixtures,
        });
        const started = await manager.startRun({
          owner: LOCAL_OWNER,
          pipeline: pipelinePath(pipeline),
          task: SAMPLE_TASK,
        });
        expect(started.ok).toBe(true);
        if (!started.ok) return;
        await waitFor(async () => {
          const detail = await store.readRun(LOCAL_OWNER, started.runId);
          return detail.stages.find((s) => s.stage_id === entry)?.status === "waiting_for_input";
        });
        const result = await manager.cancelRun(started.runId, "stop waiting");
        expect(result.ok).toBe(true);
        await Promise.race([
          started.done.catch(() => undefined),
          new Promise((resolve) => setTimeout(resolve, 2000)),
        ]);

        const detail = await store.readRun(LOCAL_OWNER, started.runId);
        expect(detail.status).toBe("cancelled");
        expect(detail.stages.find((s) => s.stage_id === entry)?.status).toBe("failed");
        const gateEvents = await store.listStageEvents(LOCAL_OWNER, started.runId, entry);
        expect(gateEvents.filter((e) => e.event === "failed")).toHaveLength(1);
        expect(gateEvents.find((e) => e.event === "failed")?.reason).toBe(OPERATOR_CANCEL_REASON);

        for (const stage of detail.stages) {
          if (stage.stage_id === entry) continue;
          expect(stage.status).toBe("skipped");
          const events = await store.listStageEvents(LOCAL_OWNER, started.runId, stage.stage_id);
          expect(events.some((e) => e.event === "failed")).toBe(false);
          expect(events.some((e) => e.event === "skipped")).toBe(true);
        }
      }
    }
  }, 90_000);

  it("retrying a cancelled gate re-opens its skipped successors", async () => {
    const prompt = {
      kind: "free_text" as const,
      id: "prompt-1",
      message: "name?",
    };
    const root = await mkdtemp(path.join(tmpdir(), "sf-cancel-retry-"));
    const store = createRunStore({ rootDir: root });
    const manager = new RunManager({
      entryOwner: LOCAL_OWNER,
      agent: scriptedFakeAgent([
        {
          type: "wait_then_emit",
          waitRequests: [prompt],
          envelope: { status: "success", summary: "ok", artifacts: [], payload: { branch: "branch-a" } },
        },
        {
          type: "emit",
          envelope: { status: "success", summary: "retried", artifacts: [], payload: { branch: "branch-a" } },
        },
        {
          type: "emit",
          envelope: { status: "success", summary: "branch-a", artifacts: [] },
        },
      ]),
      store,
      cwd: fixtures,
    });
    const started = await manager.startRun({
      owner: LOCAL_OWNER,
      pipeline: pipelinePath("route-if-exclusive"),
      task: SAMPLE_TASK,
    });
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    await waitFor(async () => {
      const detail = await store.readRun(LOCAL_OWNER, started.runId);
      return detail.stages.find((s) => s.stage_id === "decide")?.status === "waiting_for_input";
    });
    expect((await manager.cancelRun(started.runId, "stop waiting")).ok).toBe(true);
    await started.done.catch(() => undefined);

    const cancelled = await store.readRun(LOCAL_OWNER, started.runId);
    expect(cancelled.stages.find((s) => s.stage_id === "branch-a")?.status).toBe("skipped");
    expect(cancelled.stages.find((s) => s.stage_id === "branch-b")?.status).toBe("skipped");

    const retried = await manager.retryStage(started.runId, "decide", { awaitRoot: false });
    expect(retried.ok).toBe(true);
    await waitFor(async () => {
      const detail = await store.readRun(LOCAL_OWNER, started.runId);
      const branchA = detail.stages.find((s) => s.stage_id === "branch-a")?.status;
      return branchA === "pending" || branchA === "running" || branchA === "succeeded";
    });
    if (retried.ok) await retried.done;
    const after = await store.readRun(LOCAL_OWNER, started.runId);
    expect(after.stages.find((s) => s.stage_id === "decide")?.status).toBe("succeeded");
    expect(after.stages.find((s) => s.stage_id === "branch-a")?.status).toBe("succeeded");
  });

  it("SF_ENGINE=next never-started successors of a cancelled gate end skipped", async () => {
    await withEnv({ SF_ENGINE: "next" }, async () => {
      const prompt = {
        kind: "free_text" as const,
        id: "prompt-1",
        message: "name?",
      };
      const root = await mkdtemp(path.join(tmpdir(), "sf-cancel-next-skip-"));
      const store = createRunStore({ rootDir: root });
      const manager = new RunManager({
        entryOwner: LOCAL_OWNER,
        agent: scriptedFakeAgent([
          {
            type: "wait_then_emit",
            waitRequests: [prompt],
            envelope: { status: "success", summary: "ok", artifacts: [], payload: { branch: "branch-a" } },
          },
        ]),
        store,
        cwd: fixtures,
        engine: "next",
      });
      const started = await manager.startRun({
        owner: LOCAL_OWNER,
        pipeline: pipelinePath("route-if-exclusive"),
        task: SAMPLE_TASK,
      });
      expect(started.ok).toBe(true);
      if (!started.ok) return;
      await waitFor(async () => {
        const detail = await store.readRun(LOCAL_OWNER, started.runId);
        return detail.stages.find((s) => s.stage_id === "decide")?.status === "waiting_for_input";
      });
      expect((await manager.cancelRun(started.runId, "stop waiting")).ok).toBe(true);
      await waitFor(async () => {
        const detail = await store.readRun(LOCAL_OWNER, started.runId);
        return (
          detail.stages.find((s) => s.stage_id === "branch-a")?.status === "skipped" &&
          detail.stages.find((s) => s.stage_id === "branch-b")?.status === "skipped"
        );
      });
      const detail = await store.readRun(LOCAL_OWNER, started.runId);
      expect(detail.status).toBe("cancelled");
      expect(detail.stages.find((s) => s.stage_id === "decide")?.status).toBe("failed");
      const gateEvents = await store.listStageEvents(LOCAL_OWNER, started.runId, "decide");
      expect(gateEvents.filter((e) => e.event === "failed")).toHaveLength(1);
      expect(gateEvents.find((e) => e.event === "failed")?.reason).toBe(OPERATOR_CANCEL_REASON);
      for (const stage of detail.stages) {
        if (stage.stage_id === "decide") continue;
        expect(stage.status).toBe("skipped");
        const events = await store.listStageEvents(LOCAL_OWNER, started.runId, stage.stage_id);
        expect(events.some((e) => e.event === "failed")).toBe(false);
        expect(events.some((e) => e.event === "skipped")).toBe(true);
      }
    });
  });

  it("a stage that finishes during cancel still ends failed", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-cancel-finish-race-"));
    const store = createRunStore({ rootDir: root });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const manager = new RunManager({
      entryOwner: LOCAL_OWNER,
      agent: {
        openStage() {
          return {
            async next() {
              await gate;
              return {
                status: "completed" as const,
                result: {
                  ok: true as const,
                  envelope: { status: "success" as const, summary: "late", artifacts: [] },
                },
              };
            },
            async close() {},
          };
        },
        async runStage() {
          await gate;
          return {
            ok: true as const,
            envelope: { status: "success" as const, summary: "late", artifacts: [] },
          };
        },
      },
      store,
      cwd: fixtures,
    });
    const started = await manager.startRun({
      owner: LOCAL_OWNER,
      pipeline: pipelinePath("single"),
      task: SAMPLE_TASK,
    });
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    await waitFor(async () => {
      const detail = await store.readRun(LOCAL_OWNER, started.runId);
      return detail.stages.find((s) => s.stage_id === "clarify")?.status === "running";
    });
    const cancel = manager.cancelRun(started.runId, "stop mid-stage");
    await waitFor(async () => {
      const detail = await store.readRun(LOCAL_OWNER, started.runId);
      return detail.stages.find((s) => s.stage_id === "clarify")?.status === "failed";
    });
    release();
    expect((await cancel).ok).toBe(true);
    await started.done.catch(() => undefined);
    const detail = await store.readRun(LOCAL_OWNER, started.runId);
    expect(detail.status).toBe("cancelled");
    expect(detail.stages.find((s) => s.stage_id === "clarify")?.status).toBe("failed");
    const events = await store.listStageEvents(LOCAL_OWNER, started.runId, "clarify");
    expect(events.some((e) => e.event === "succeeded")).toBe(false);
    expect(events.find((e) => e.event === "failed")?.reason).toBe(OPERATOR_CANCEL_REASON);
    await expect(store.readEnvelope(LOCAL_OWNER, started.runId, "clarify")).rejects.toThrow();
  });

  it("records usage once when cancel skips the late terminal write", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-cancel-usage-once-"));
    const store = createRunStore({ rootDir: root });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const usage = {
      costUsd: 1.25,
      models: {
        "anthropic/claude-sonnet-4-5": {
          inputTokens: 10,
          outputTokens: 4,
          cacheReadInputTokens: 0,
          cacheCreationInputTokens: 0,
          costUsd: 1.25,
        },
      },
    };
    const manager = new RunManager({
      entryOwner: LOCAL_OWNER,
      agent: {
        openStage() {
          return {
            async next() {
              await gate;
              return {
                status: "completed" as const,
                result: {
                  ok: true as const,
                  envelope: { status: "success" as const, summary: "late", artifacts: [] },
                  usage,
                },
              };
            },
            async close() {},
          };
        },
        async runStage() {
          await gate;
          return {
            ok: true as const,
            envelope: { status: "success" as const, summary: "late", artifacts: [] },
            usage,
          };
        },
      },
      store,
      cwd: fixtures,
    });
    const started = await manager.startRun({
      owner: LOCAL_OWNER,
      pipeline: pipelinePath("single"),
      task: SAMPLE_TASK,
    });
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    await waitFor(async () => {
      const detail = await store.readRun(LOCAL_OWNER, started.runId);
      return detail.stages.find((s) => s.stage_id === "clarify")?.status === "running";
    });
    const cancel = manager.cancelRun(started.runId, "stop mid-stage");
    await waitFor(async () => {
      const detail = await store.readRun(LOCAL_OWNER, started.runId);
      return detail.stages.find((s) => s.stage_id === "clarify")?.status === "failed";
    });
    release();
    expect((await cancel).ok).toBe(true);
    await started.done.catch(() => undefined);
    const execution = await store.getStageExecution(LOCAL_OWNER, started.runId, "clarify", 1);
    expect(execution.cost_usd).toBe(1.25);
    expect(execution.usage).toEqual(usage);
    const events = await store.listStageEvents(LOCAL_OWNER, started.runId, "clarify");
    expect(events.filter((e) => e.event === "failed")).toHaveLength(1);
    expect(events.some((e) => e.event === "succeeded")).toBe(false);
  });

  it("cancelling a failed run still fails a live sibling that finishes late", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-cancel-failed-sibling-"));
    const store = createRunStore({ rootDir: root });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const keyed = stageKeyedAgent({
      clarify: [{ type: "emit", envelope: { status: "success", summary: "clarify", artifacts: [] } }],
      "design-doc": [{ type: "emit", envelope: { status: "failure", summary: "design-fail", artifacts: [] } }],
    });
    const manager = new RunManager({
      entryOwner: LOCAL_OWNER,
      agent: {
        openStage(input) {
          if ((input.stageId ?? input.stage.id) === "implementation-plan") {
            return {
              async next() {
                await gate;
                return {
                  status: "completed" as const,
                  result: {
                    ok: true as const,
                    envelope: { status: "success" as const, summary: "late-plan", artifacts: [] },
                  },
                };
              },
              async close() {},
            };
          }
          return keyed.openStage(input);
        },
        runStage(input) {
          return keyed.runStage(input);
        },
      },
      store,
      cwd: fixtures,
      maxActiveStagesPerRun: 4,
    });
    const started = await manager.startRun({
      owner: LOCAL_OWNER,
      pipeline: pipelinePath("parallel-retry-fanout"),
      task: SAMPLE_TASK,
    });
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    await waitFor(async () => {
      const detail = await store.readRun(LOCAL_OWNER, started.runId);
      return (
        detail.stages.find((s) => s.stage_id === "design-doc")?.status === "failed" &&
        detail.stages.find((s) => s.stage_id === "implementation-plan")?.status === "running"
      );
    });
    await store.updateRunStatus(LOCAL_OWNER, started.runId, "failed");
    const cancel = manager.cancelRun(started.runId, "stop sibling");
    await waitFor(async () => {
      const detail = await store.readRun(LOCAL_OWNER, started.runId);
      return detail.stages.find((s) => s.stage_id === "implementation-plan")?.status === "failed";
    });
    release();
    expect((await cancel).ok).toBe(true);
    const detail = await store.readRun(LOCAL_OWNER, started.runId);
    expect(detail.status).toBe("failed");
    expect(detail.stages.find((s) => s.stage_id === "implementation-plan")?.status).toBe("failed");
    const events = await store.listStageEvents(LOCAL_OWNER, started.runId, "implementation-plan");
    expect(events.some((e) => e.event === "succeeded")).toBe(false);
  });

  it("is idempotent on already-cancelled runs", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-cancel-idem-"));
    const store = createRunStore({ rootDir: root });
    const manager = new RunManager({
      entryOwner: LOCAL_OWNER,
      agent: reconcileAgent(),
      store,
      cwd: fixtures,
    });

    const run = await store.createRun({
      owner: LOCAL_OWNER,
      pipelineId: "docs-only",
      taskYaml: "id: t\ngoal: g\n",
    });
    await store.appendStageEvent(LOCAL_OWNER, run.runId, "build", { event: "started" });
    await store.updateRunStatus(LOCAL_OWNER, run.runId, "running");

    const first = await manager.cancelRun(run.runId, "first");
    expect(first).toEqual({ ok: true, runId: run.runId });

    const eventsAfterFirst = await store.listStageEvents(LOCAL_OWNER, run.runId, "build");
    const failedCount = eventsAfterFirst.filter((e) => e.event === "failed")
      .length;

    const second = await manager.cancelRun(run.runId, "second");
    expect(second).toEqual({ ok: true, runId: run.runId });

    const eventsAfterSecond = await store.listStageEvents(LOCAL_OWNER, run.runId, "build");
    expect(eventsAfterSecond.filter((e) => e.event === "failed").length).toBe(
      failedCount,
    );
    const meta = await store.readRunMeta(LOCAL_OWNER, run.runId);
    expect(meta.cancel_reason).toBe("first");
  });

  it("returns 409 when cancelling a succeeded run", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-cancel-409-"));
    const store = createRunStore({ rootDir: root });
    const manager = new RunManager({
      entryOwner: LOCAL_OWNER,
      agent: reconcileAgent(),
      store,
      cwd: fixtures,
    });

    const run = await store.createRun({
      owner: LOCAL_OWNER,
      pipelineId: "docs-only",
      taskYaml: "id: t\ngoal: g\n",
    });
    await store.updateRunStatus(LOCAL_OWNER, run.runId, "succeeded");

    const result = await manager.cancelRun(run.runId, "too late");
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.status).toBe(409);
  });

  it("writeTerminalRunStatus refuses to overwrite cancelled", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-cancel-sched-"));
    const store = createRunStore({ rootDir: root });
    const run = await store.createRun({
      owner: LOCAL_OWNER,
      pipelineId: "docs-only",
      taskYaml: "id: t\ngoal: g\n",
    });
    await store.updateRunStatus(LOCAL_OWNER, run.runId, "cancelled");
    await store.setCancelReason(LOCAL_OWNER, run.runId, "already cancelled");

    await writeTerminalRunStatus(store, LOCAL_OWNER, run.runId, "failed");
    await writeTerminalRunStatus(store, LOCAL_OWNER, run.runId, "succeeded");

    const meta = await store.readRunMeta(LOCAL_OWNER, run.runId);
    expect(meta.status).toBe("cancelled");
    expect(meta.cancel_reason).toBe("already cancelled");
  });
});
