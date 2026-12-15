import { describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createCompletedOnlyStageHandle,
  type StagePort,
  type StageRunInput,
} from "../src/agent/port.js";
import { scriptedFakeAgent } from "../src/agent/fakeAgent.js";
import { loadPipeline } from "../src/config/loadPipeline.js";
import { loadTaskFromYaml } from "../src/config/loadTask.js";
import { runPipeline } from "../src/runtime/pipelineRunner.js";
import {
  resumeRun,
  runPipelineDag,
} from "../src/runtime/pipelineScheduler.js";
import { RunManager } from "../src/runtime/runManager.js";
import { createRunStore } from "../src/runstore/createStore.js";
import { buildPipelineDagSnapshotFromLoaded } from "../src/runstore/pipelineDagSnapshot.js";
import type { StageProcessLauncher } from "../src/runtime/stageProcessLauncher.js";
import { okEnvelope } from "./helpers/envelopes.js";
import { pipelinePath, SAMPLE_TASK } from "./helpers/fixturePaths.js";
import { waitFor } from "./helpers/waitFor.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";

const fixtures = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "fixtures",
);

function gatedParallelAgent(options: {
  gate: Promise<void>;
  behaviorsByStage: Record<
    string,
    { summary: string; fail?: boolean }
  >;
}): StagePort & {
  openCounts: Map<string, number>;
  concurrent: number;
  maxConcurrent: number;
} {
  const openCounts = new Map<string, number>();
  let concurrent = 0;
  let maxConcurrent = 0;

  const agent: StagePort & {
    openCounts: Map<string, number>;
    concurrent: number;
    maxConcurrent: number;
  } = {
    openCounts,
    concurrent: 0,
    maxConcurrent: 0,
    openStage(input: StageRunInput) {
      const spec = options.behaviorsByStage[input.stage.id];
      if (input.stage.id === "clarify") {
        return createCompletedOnlyStageHandle({
          stageId: input.stage.id,
          run: async () => ({
            ok: true as const,
            envelope: okEnvelope(spec?.summary ?? "root"),
          }),
        });
      }
      openCounts.set(
        input.stage.id,
        (openCounts.get(input.stage.id) ?? 0) + 1,
      );
      concurrent += 1;
      maxConcurrent = Math.max(maxConcurrent, concurrent);
      agent.concurrent = concurrent;
      agent.maxConcurrent = maxConcurrent;

      return createCompletedOnlyStageHandle({
        stageId: input.stage.id,
        run: async () => {
          await options.gate;
          concurrent -= 1;
          agent.concurrent = concurrent;
          if (spec?.fail) {
            return { ok: false as const, reason: "branch failed" };
          }
          return {
            ok: true as const,
            envelope: okEnvelope(spec?.summary ?? "ok"),
          };
        },
      });
    },
    async runStage(input) {
      const handle = agent.openStage(input);
      const event = await handle.next();
      await handle.close();
      if (event.status === "waiting_for_input") {
        return {
          ok: false,
          reason: "unexpected wait",
        };
      }
      return event.result;
    },
  };

  return agent;
}

async function prepareProcessPipeline(
  root: string,
  pipelineId: string,
) {
  const store = createRunStore({ rootDir: root });
  const taskPath = SAMPLE_TASK;
  const taskYaml = await readFile(taskPath, "utf8");
  const task = loadTaskFromYaml(taskYaml, taskPath);
  const loaded = await loadPipeline(pipelinePath(pipelineId), { cwd: fixtures });
  const run = await store.createRun({
    owner: LOCAL_OWNER,
    pipelineId: loaded.pipeline.id,
    taskYaml,
    taskId: task.id,
    pipelineDag: buildPipelineDagSnapshotFromLoaded(loaded),
  });
  const agent = { openStage: vi.fn(), runStage: vi.fn() };
  return {
    prepared: {
      entryOwner: LOCAL_OWNER,
      task,
      loaded,
      run: { owner: LOCAL_OWNER, runId: run.runId, workspaceDir: run.workspaceDir },
      agent,
      store,
      cwd: fixtures,
    },
    store,
  };
}

describe("parallel pipeline scheduler process mode", () => {
  it("mock launcher runs parallel siblings concurrently", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-parallel-process-"));
    const { prepared, store } = await prepareProcessPipeline(
      root,
      "parallel-after-clarify",
    );
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let concurrent = 0;
    let maxConcurrent = 0;

    const launch = vi.fn(
      async ({
        runId,
        stageId,
      }: {
        runId: string;
        stageId: string;
      }) => {
        if (stageId === "design-doc" || stageId === "implementation-plan") {
          concurrent += 1;
          maxConcurrent = Math.max(maxConcurrent, concurrent);
          await gate;
          concurrent -= 1;
        }
        await store.writeEnvelope(LOCAL_OWNER, runId, stageId, okEnvelope(stageId));
        return { type: "succeeded" as const };
      },
    );
    const mockLauncher = { launch } as unknown as StageProcessLauncher;

    const runPromise = runPipelineDag({
      prepared,
      maxActiveStagesPerRun: 3,
      executionMode: "process",
      stageProcessLauncher: mockLauncher,
    });

    await waitFor(() => maxConcurrent >= 2);
    expect(maxConcurrent).toBeGreaterThanOrEqual(2);
    release();
    const result = await runPromise;

    expect(result.outcome).toBe("succeeded");
    expect(result.ok).toBe(true);
    expect(launch).toHaveBeenCalledWith(
      expect.objectContaining({ stageId: "design-doc" }),
    );
    expect(launch).toHaveBeenCalledWith(
      expect.objectContaining({ stageId: "implementation-plan" }),
    );
    for (const [args] of launch.mock.calls) {
      expect(args).not.toHaveProperty("priorEnvelope");
    }
  });

  it("waiting stage does not block sibling scheduling", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-parallel-process-"));
    const { prepared, store } = await prepareProcessPipeline(
      root,
      "parallel-after-clarify",
    );
    const launched: string[] = [];

    const launch = vi.fn(
      async ({
        runId,
        stageId,
      }: {
        runId: string;
        stageId: string;
      }) => {
        launched.push(stageId);
        if (stageId === "design-doc") {
          await store.appendStageEvent(LOCAL_OWNER, runId, stageId, {
            event: "waiting_for_input",
          });
          return { type: "waiting" as const };
        }
        await store.writeEnvelope(LOCAL_OWNER, runId, stageId, okEnvelope(stageId));
        return { type: "succeeded" as const };
      },
    );
    const mockLauncher = { launch } as unknown as StageProcessLauncher;

    const runPromise = runPipelineDag({
      prepared,
      maxActiveStagesPerRun: 3,
      executionMode: "process",
      stageProcessLauncher: mockLauncher,
    });

    await waitFor(() => launched.includes("implementation-plan"));
    const result = await runPromise;

    expect(launched).toContain("design-doc");
    expect(launched).toContain("implementation-plan");
    expect(result.outcome).toBe("waiting");
    expect(result.ok).toBe(false);

    const detail = await store.readRun(LOCAL_OWNER, prepared.run.runId);
    expect(detail.status).toBe("running");
    expect(
      detail.stages.find((s) => s.stage_id === "design-doc")?.status,
    ).toBe("waiting_for_input");
  });

  it("waiting plus scheduling halt is failed not waiting", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-parallel-halt-wait-"));
    const { prepared, store } = await prepareProcessPipeline(
      root,
      "parallel-after-clarify",
    );

    const launch = vi.fn(
      async ({
        runId,
        stageId,
      }: {
        runId: string;
        stageId: string;
      }) => {
        if (stageId === "design-doc") {
          await store.appendStageEvent(LOCAL_OWNER, runId, stageId, {
            event: "waiting_for_input",
          });
          return { type: "waiting" as const };
        }
        if (stageId === "implementation-plan") {
          return { type: "failed" as const, reason: "sibling exploded" };
        }
        await store.writeEnvelope(LOCAL_OWNER, runId, stageId, okEnvelope(stageId));
        return { type: "succeeded" as const };
      },
    );
    const mockLauncher = { launch } as unknown as StageProcessLauncher;

    const result = await runPipelineDag({
      prepared,
      maxActiveStagesPerRun: 3,
      executionMode: "process",
      stageProcessLauncher: mockLauncher,
    });

    expect(result.outcome).toBe("failed");
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("sibling exploded");
  });

  it("process mode succeeded without envelope fails the stage", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-no-envelope-"));
    const { prepared } = await prepareProcessPipeline(
      root,
      "parallel-after-clarify",
    );

    const launch = vi.fn(async () => ({ type: "succeeded" as const }));
    const mockLauncher = { launch } as unknown as StageProcessLauncher;

    const result = await runPipelineDag({
      prepared,
      maxActiveStagesPerRun: 3,
      executionMode: "process",
      stageProcessLauncher: mockLauncher,
    });

    expect(result.outcome).toBe("failed");
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/envelope/i);
  });

  it("resumeRun hasActive early return is waiting not succeeded", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-resume-active-"));
    const { prepared, store } = await prepareProcessPipeline(
      root,
      "parallel-after-clarify",
    );
    const runId = prepared.run.runId;

    await store.createStageExecution(LOCAL_OWNER, runId, "clarify");
    await store.appendStageEvent(LOCAL_OWNER, runId, "clarify", { event: "started" });
    await store.writeEnvelope(LOCAL_OWNER, runId, "clarify", okEnvelope("clarify"));
    await store.appendStageEvent(LOCAL_OWNER, runId, "clarify", { event: "succeeded" });

    await store.createStageExecution(LOCAL_OWNER, runId, "design-doc");
    await store.appendStageEvent(LOCAL_OWNER, runId, "design-doc", { event: "started" });
    await store.appendStageEvent(LOCAL_OWNER, runId, "design-doc", {
      event: "waiting_for_input",
    });

    await store.createStageExecution(LOCAL_OWNER, runId, "implementation-plan");
    await store.appendStageEvent(LOCAL_OWNER, runId, "implementation-plan", {
      event: "started",
    });

    const result = await resumeRun({
      prepared,
      maxActiveStagesPerRun: 3,
      resumeFromStageId: "design-doc",
      initialPrior: okEnvelope("design-doc"),
      executionMode: "process",
    });

    expect(result.outcome).toBe("waiting");
    expect(result.ok).toBe(false);
  });
});

describe("parallel pipeline scheduler (U3–U6)", () => {
  it("AE1: fan-out runs B and C concurrently with ancestor envelope copy", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-parallel-"));
    const store = createRunStore({ rootDir: root });
    const priors: Record<string, string | undefined> = {};
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const agent = gatedParallelAgent({
      gate,
      behaviorsByStage: {
        clarify: { summary: "ancestor" },
        "design-doc": { summary: "branch-b" },
        "implementation-plan": { summary: "branch-c" },
      },
    });

    const wrapped = {
      openStage(input: StageRunInput) {
        priors[input.stage.id] = input.priorEnvelope?.summary;
        return agent.openStage(input);
      },
      runStage(input: StageRunInput) {
        return agent.runStage(input);
      },
    };

    const runPromise = runPipeline({
      owner: LOCAL_OWNER,
      agent: wrapped,
      store,
      taskPath: SAMPLE_TASK,
      pipeline: pipelinePath("parallel-after-clarify"),
      cwd: fixtures,
    });

    await waitFor(() => agent.maxConcurrent >= 2);
    expect(agent.maxConcurrent).toBeGreaterThanOrEqual(2);
    release();
    const result = await runPromise;

    expect(result.ok).toBe(true);
    expect(priors["design-doc"]).toBe("ancestor");
    expect(priors["implementation-plan"]).toBe("ancestor");
  });

  it("AE2: ceiling 3 with five siblings — max 3 concurrent, rest after drain", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-parallel-"));
    const store = createRunStore({ rootDir: root });
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const agent = gatedParallelAgent({
      gate,
      behaviorsByStage: {
        clarify: { summary: "root" },
        "parallel-branch-a": { summary: "a" },
        "parallel-branch-b": { summary: "b" },
        "parallel-branch-c": { summary: "c" },
        "parallel-branch-d": { summary: "d" },
        "parallel-branch-e": { summary: "e" },
      },
    });

    const runPromise = runPipeline({
      owner: LOCAL_OWNER,
      agent,
      store,
      taskPath: SAMPLE_TASK,
      pipeline: pipelinePath("parallel-five-fork"),
      cwd: fixtures,
      maxActiveStagesPerRun: 3,
    });

    await waitFor(() => agent.maxConcurrent >= 3);
    expect(agent.maxConcurrent).toBe(3);
    expect(agent.concurrent).toBe(3);

    release();
    const result = await runPromise;
    expect(result.ok).toBe(true);
    expect(agent.openCounts.get("parallel-branch-a")).toBe(1);
    expect(agent.openCounts.get("parallel-branch-e")).toBe(1);
  });

  it("AE3: branch failure drains in-flight sibling; clarify artifacts remain", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-parallel-"));
    const store = createRunStore({ rootDir: root });
    let releaseC: () => void = () => undefined;
    const cGate = new Promise<void>((resolve) => {
      releaseC = resolve;
    });

    const clarifyAgent = scriptedFakeAgent([
      {
        type: "emit",
        envelope: okEnvelope("ancestor", {
          artifacts: ["stages/clarify/attempts/1/artifacts/a.md"],
        }),
      },
    ]);

    const agent = {
      openStage(input: StageRunInput) {
        if (input.stage.id === "implementation-plan") {
          return createCompletedOnlyStageHandle({
            stageId: input.stage.id,
            run: async () => {
              await cGate;
              return {
                ok: true as const,
                envelope: okEnvelope("branch-c"),
              };
            },
          });
        }
        if (input.stage.id === "design-doc") {
          return createCompletedOnlyStageHandle({
            stageId: input.stage.id,
            run: async () => ({
              ok: false as const,
              reason: "branch-b failed",
            }),
          });
        }
        return clarifyAgent.openStage(input);
      },
      async runStage(input: StageRunInput) {
        const handle = agent.openStage(input);
        const event = await handle.next();
        await handle.close();
        if (event.status === "waiting_for_input") {
          return { ok: false as const, reason: "wait" };
        }
        return event.result;
      },
    };

    const runPromise = runPipeline({
      owner: LOCAL_OWNER,
      agent,
      store,
      taskPath: SAMPLE_TASK,
      pipeline: pipelinePath("parallel-after-clarify"),
      cwd: fixtures,
    });

    await waitFor(async () => {
      const runs = await store.listRuns(LOCAL_OWNER);
      if (runs.length === 0) return false;
      const detail = await store.readRun(LOCAL_OWNER, runs[0]!.run_id);
      return detail.stages.some((s) => s.stage_id === "implementation-plan");
    });

    releaseC();
    const result = await runPromise;
    expect(result.outcome).toBe("failed");
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("branch-b failed");

    const runId = result.runId;
    await expect(store.readEnvelope(LOCAL_OWNER, runId, "clarify")).resolves.toBeDefined();
    const detail = await store.readRun(LOCAL_OWNER, runId);
    expect(
      detail.stages.find((s) => s.stage_id === "design-doc")?.status,
    ).toBe("failed");
    expect(
      detail.stages.find((s) => s.stage_id === "implementation-plan")?.status,
    ).toBe("succeeded");
  });

  it("AE5: C may run while B waits; answer unblocks only B subtree", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-parallel-"));
    const store = createRunStore({ rootDir: root });
    const opened: string[] = [];
    const priors: Record<string, string | undefined> = {};

    const clarifyAgent = scriptedFakeAgent([
      {
        type: "emit",
        envelope: okEnvelope("ancestor"),
      },
    ]);
    const designDocAgent = scriptedFakeAgent([
      {
        type: "wait_then_emit",
        waitRequests: ["need-input"],
        envelope: okEnvelope("branch-b"),
      },
    ]);
    const implPlanAgent = scriptedFakeAgent([
      {
        type: "emit",
        envelope: okEnvelope("branch-c"),
      },
    ]);

    const agent = {
      openStage(input: Parameters<typeof clarifyAgent.openStage>[0]) {
        opened.push(input.stage.id);
        priors[input.stage.id] = input.priorEnvelope?.summary;
        if (input.stage.id === "clarify") return clarifyAgent.openStage(input);
        if (input.stage.id === "design-doc") return designDocAgent.openStage(input);
        if (input.stage.id === "implementation-plan") {
          return implPlanAgent.openStage(input);
        }
        return clarifyAgent.openStage(input);
      },
      runStage(input: Parameters<typeof clarifyAgent.runStage>[0]) {
        const handle = agent.openStage(input);
        return (async () => {
          const event = await handle.next();
          await handle.close();
          if (event.status === "waiting_for_input") {
            return { ok: false as const, reason: "wait" };
          }
          return event.result;
        })();
      },
    };

    const manager = new RunManager({
  entryOwner: LOCAL_OWNER, agent, store, cwd: fixtures });
    const started = await manager.startRun({
      owner: LOCAL_OWNER,
      pipeline: pipelinePath("parallel-hitl-fork"),
      task: SAMPLE_TASK,
    });
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    await waitFor(async () => {
      const detail = await store.readRun(LOCAL_OWNER, started.runId);
      return (
        detail.stages.find((s) => s.stage_id === "design-doc")?.status ===
        "waiting_for_input"
      );
    });

    await waitFor(async () => opened.includes("implementation-plan"));
    expect(priors["implementation-plan"]).toBe("ancestor");

    const delivered = await manager.deliverAnswer(
      started.runId,
      "design-doc",
      "approved",
    );
    expect(delivered.ok).toBe(true);

    await waitFor(async () => {
      const detail = await store.readRun(LOCAL_OWNER, started.runId);
      return detail.status === "succeeded";
    });

    expect(priors["design-doc"]).toBe("ancestor");
    expect(priors["implementation-plan"]).toBe("ancestor");
  });

  it("halted run does not start pending stages when a slot frees", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-parallel-"));
    const store = createRunStore({ rootDir: root });
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const agent = gatedParallelAgent({
      gate,
      behaviorsByStage: {
        clarify: { summary: "root" },
        "parallel-branch-a": { summary: "a", fail: true },
        "parallel-branch-b": { summary: "b" },
        "parallel-branch-c": { summary: "c" },
      },
    });

    const runPromise = runPipeline({
      owner: LOCAL_OWNER,
      agent,
      store,
      taskPath: SAMPLE_TASK,
      pipeline: pipelinePath("parallel-five-fork"),
      cwd: fixtures,
      maxActiveStagesPerRun: 2,
    });

    await waitFor(() => agent.concurrent >= 2);
    release();
    const result = await runPromise;
    expect(result.ok).toBe(false);
    expect(agent.openCounts.get("parallel-branch-d")).toBeUndefined();
    expect(agent.openCounts.get("parallel-branch-e")).toBeUndefined();
  });
});
