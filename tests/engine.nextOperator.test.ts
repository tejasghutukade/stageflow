import http from "node:http";
import type { AddressInfo } from "node:net";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ZodType } from "zod";
import { stageTimeoutReason } from "../src/agent/stageTimeout.js";
import type { OpaqueAnswer, StageHandle, StagePort, StageRunInput } from "../src/agent/port.js";
import { scriptedFakeAgent } from "../src/agent/fakeAgent.js";
import { runRunsCommand } from "../src/cli/runsCommand.js";
import { createLogger } from "../src/logging/logger.js";
import { registerCatalogTools } from "../src/mcp/catalogTools.js";
import type { McpToolDeps } from "../src/mcp/deps.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import { createRunStore } from "../src/runstore/createStore.js";
import { buildDebugBundle } from "../src/runstore/debugBundle.js";
import { attemptSessionPath } from "../src/runstore/workspaceLayout.js";
import { RunManager } from "../src/runtime/runManager.js";
import { handleRunControlRoutes } from "../src/server/runControlRoutes.js";
import { handleRunReadRoutes } from "../src/server/runReadRoutes.js";
import type { Json } from "../src/server/routeSupport.js";
import type { AskOperatorPrompt } from "../src/tools/askOperator.js";
import { stageKeyedAgent } from "./helpers/stageKeyedAgent.js";
import { okEnvelope } from "./helpers/envelopes.js";
import { FIXTURES_ROOT, pipelinePath, SAMPLE_TASK, SINGLE_PIPELINE } from "./helpers/fixturePaths.js";
import { withEnv } from "./helpers/withEnv.js";
import { runWithOwner } from "../src/owner/context.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("SF_ENGINE=next operator actions", () => {
  it("retries a failed stage over HTTP and the read surfaces stay on the run tables", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-next-op-"));
    roots.push(root);
    const store = createRunStore({ rootDir: root });
    const agent = stageKeyedAgent({
      clarify: [
        { type: "throw", message: "scripted failure" },
        { type: "emit", envelope: okEnvelope("clarify") },
      ],
    });
    const manager = new RunManager({
      entryOwner: LOCAL_OWNER,
      agent,
      store,
      cwd: FIXTURES_ROOT,
      executionMode: "inprocess",
      maxActiveStagesPerRun: 4,
      engine: "next",
    });
    const started = await manager.startRun({
      owner: LOCAL_OWNER,
      pipeline: SINGLE_PIPELINE,
      task: SAMPLE_TASK,
      projectRoot: FIXTURES_ROOT,
    });
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    const outcome = await started.done;
    expect(outcome?.outcome, JSON.stringify(outcome)).toBe("failed");
    expect((await store.readRunMeta(LOCAL_OWNER, started.runId)).engine).toBe("next");

    const { base, close } = await listen(manager, store, FIXTURES_ROOT);
    try {
      const retry = await fetch(`${base}/api/runs/${started.runId}/stages/clarify/retry`, { method: "POST", body: "{}" });
      const retryText = await retry.text();
      const detail = await store.readRun(LOCAL_OWNER, started.runId);
      expect(retry.status, `${retryText} stages=${JSON.stringify(detail.stages.map((stage) => ({ id: stage.stage_id, status: stage.status })))} outcome=${JSON.stringify(outcome)}`).toBe(202);
      const retryBody = JSON.parse(retryText) as { runId: string; stageId: string; attemptIndex: number };
      expect(retryBody).toMatchObject({ runId: started.runId, stageId: "clarify" });
      expect(retryBody.attemptIndex).toBeGreaterThan(1);
      const deadline = Date.now() + 20_000;
      let status = "";
      while (Date.now() < deadline) {
        status = (await store.readRun(LOCAL_OWNER, started.runId)).status;
        if (status === "succeeded") break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(status).toBe("succeeded");

      const got = await fetch(`${base}/api/runs/${started.runId}`);
      expect(got.status).toBe(200);
      const consoleBody = (await got.json()) as { stages: Array<{ stage_id: string; status: string; attempt_count: number }> };
      expect(consoleBody.stages).toEqual([
        expect.objectContaining({ stage_id: "clarify", status: "succeeded", attempt_count: 2 }),
      ]);

      const shown = await showRun(store, started.runId);
      expect(shown.stages).toEqual([
        expect.objectContaining({ stage_id: "clarify", status: "succeeded" }),
      ]);

      const bundle = await buildDebugBundle(store, LOCAL_OWNER, started.runId);
      const bundled = bundle.stage_events.stages.find((stage) => stage.stage_id === "clarify");
      expect(bundled?.attempts.map((attempt) => attempt.attempt)).toEqual([1, 2]);

      const mcp = await readGetRun(manager, store, started.runId);
      expect(mcp.stages).toEqual([
        expect.objectContaining({ stage_id: "clarify", status: "succeeded" }),
      ]);

      const cancel = await fetch(`${base}/api/runs/${started.runId}/cancel`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ reason: "too late" }),
      });
      expect(cancel.status).toBe(409);
    } finally {
      await close();
    }
  });

  it("resumes a timed-out stage over HTTP before the resumed attempt finishes", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const agent = countingGate(gate);
    const { store, manager, base, close } = await setup(agent);
    try {
      const started = await manager.startRun({
        owner: LOCAL_OWNER,
        pipeline: SINGLE_PIPELINE,
        task: SAMPLE_TASK,
        projectRoot: FIXTURES_ROOT,
      });
      expect(started.ok).toBe(true);
      if (!started.ok) return;
      await poll(async () => (await store.readRun(LOCAL_OWNER, started.runId)).stages[0]?.status === "failed");
      const sessionFile = attemptSessionPath(store.getWorkspaceDir(started.runId), "clarify", 1);
      await mkdir(path.dirname(sessionFile), { recursive: true });
      await writeFile(sessionFile, "{\"role\":\"assistant\",\"text\":\"partial\"}\n");
      const startedAt = Date.now();
      const resume = await fetch(`${base}/api/runs/${started.runId}/stages/clarify/resume`, { method: "POST", body: "{}" });
      expect(resume.status).toBe(202);
      expect(Date.now() - startedAt).toBeLessThan(1_000);
      expect((await resume.json()) as { attemptIndex: number }).toMatchObject({
        runId: started.runId,
        stageId: "clarify",
        attemptIndex: 1,
      });
      expect((await store.readRun(LOCAL_OWNER, started.runId)).status).not.toBe("succeeded");
      release();
      await poll(async () => (await store.readRun(LOCAL_OWNER, started.runId)).status === "succeeded");
      const detail = await store.readRun(LOCAL_OWNER, started.runId);
      expect(detail.stages[0]).toMatchObject({ stage_id: "clarify", status: "succeeded", attempt_count: 1 });
    } finally {
      release();
      await close();
    }
  });

  it("records failed when a timed-out resume cannot reopen the stage", async () => {
    let opens = 0;
    const agent: StagePort = {
      openStage(input) {
        opens += 1;
        if (opens === 1) {
          return scriptedFakeAgent([{ type: "throw", message: stageTimeoutReason(1000) }]).openStage(input);
        }
        throw new Error("resume open failed");
      },
    };
    const { store, manager, base, close } = await setup(agent);
    try {
      const started = await manager.startRun({
        owner: LOCAL_OWNER,
        pipeline: SINGLE_PIPELINE,
        task: SAMPLE_TASK,
        projectRoot: FIXTURES_ROOT,
      });
      expect(started.ok).toBe(true);
      if (!started.ok) return;
      await poll(async () => (await store.readRun(LOCAL_OWNER, started.runId)).stages[0]?.status === "failed");
      const sessionFile = attemptSessionPath(store.getWorkspaceDir(started.runId), "clarify", 1);
      await mkdir(path.dirname(sessionFile), { recursive: true });
      await writeFile(sessionFile, "{\"role\":\"assistant\",\"text\":\"partial\"}\n");
      const resume = await fetch(`${base}/api/runs/${started.runId}/stages/clarify/resume`, { method: "POST", body: "{}" });
      expect(resume.status).toBe(202);
      await poll(async () => {
        const events = await store.listStageEvents(LOCAL_OWNER, started.runId, "clarify", 1);
        return events.some((event) => event.event === "failed" && event.reason === "resume open failed");
      });
      const detail = await store.readRun(LOCAL_OWNER, started.runId);
      expect(detail.stages[0]).toMatchObject({ stage_id: "clarify", status: "failed" });
      const events = await store.listStageEvents(LOCAL_OWNER, started.runId, "clarify", 1);
      const resumedAt = events.findIndex((event) => event.event === "resumed");
      expect(resumedAt).toBeGreaterThanOrEqual(0);
      expect(events.slice(resumedAt + 1).some((event) => event.event === "failed")).toBe(true);
      expect(events.filter((event) => event.event === "failed").at(-1)?.reason).toBe("resume open failed");
    } finally {
      await close();
    }
  });

  it("abandons a running stage over HTTP and the read model shows it failed", async () => {
    const hold = holdUntilFailed();
    const { store, manager, base, close } = await setup(hold.agent);
    try {
      const started = await manager.startRun({
        owner: LOCAL_OWNER,
        pipeline: SINGLE_PIPELINE,
        task: SAMPLE_TASK,
        projectRoot: FIXTURES_ROOT,
      });
      expect(started.ok).toBe(true);
      if (!started.ok) return;
      hold.watch(store, started.runId);
      await poll(async () => (await store.readRun(LOCAL_OWNER, started.runId)).stages[0]?.status === "running");
      const startedAt = Date.now();
      const abandon = await fetch(`${base}/api/runs/${started.runId}/stages/clarify/abandon`, { method: "POST", body: "{}" });
      expect(abandon.status).toBe(202);
      expect(Date.now() - startedAt).toBeLessThan(1_000);
      expect(await abandon.json()).toMatchObject({ ok: true, runId: started.runId, stageId: "clarify" });
      await poll(async () => (await store.readRun(LOCAL_OWNER, started.runId)).status === "failed");
      const detail = await store.readRun(LOCAL_OWNER, started.runId);
      expect(detail.stages[0]).toMatchObject({ stage_id: "clarify", status: "failed" });
      expect((await showRun(store, started.runId)).stages[0]).toMatchObject({ stage_id: "clarify", status: "failed" });
    } finally {
      hold.stop();
      await close();
    }
  });

  it("answers a gate over HTTP before the stage finishes", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const prompt: AskOperatorPrompt = {
      kind: "free_text",
      id: "prompt-1",
      message: "What should the module name be?",
    };
    const inner = scriptedFakeAgent([
      { type: "wait_then_emit", waitRequests: [prompt], envelope: okEnvelope("clarify") },
    ]);
    const agent: StagePort = {
      openStage(input) {
        const handle = inner.openStage(input);
        return {
          stageId: handle.stageId,
          async next() {
            const event = await handle.next();
            if (event.status === "completed") await gate;
            return event;
          },
          deliverAnswer: (answer) => handle.deliverAnswer(answer),
          close: (options) => handle.close(options),
        };
      },
    };
    const { store, manager, base, close } = await setup(agent);
    try {
      const startedRun = await manager.startRun({
        owner: LOCAL_OWNER,
        pipeline: SINGLE_PIPELINE,
        task: SAMPLE_TASK,
        projectRoot: FIXTURES_ROOT,
      });
      expect(startedRun.ok).toBe(true);
      if (!startedRun.ok) return;
      const started = startedRun.runId;
      await poll(async () => (await store.readRun(LOCAL_OWNER, started)).stages[0]?.status === "waiting_for_input");
      const startedAt = Date.now();
      const answer = await fetch(`${base}/api/runs/${started}/stages/clarify/answer`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ promptId: "prompt-1", kind: "free_text", text: "payments" }),
      });
      expect(answer.status).toBe(202);
      expect(Date.now() - startedAt).toBeLessThan(1_000);
      expect(await answer.json()).toMatchObject({ ok: true });
      expect((await store.readRun(LOCAL_OWNER, started)).status).not.toBe("succeeded");
      release();
      await poll(async () => (await store.readRun(LOCAL_OWNER, started)).status === "succeeded");
      expect((await store.readRun(LOCAL_OWNER, started)).stages[0]).toMatchObject({ stage_id: "clarify", status: "succeeded" });
    } finally {
      release();
      await close();
    }
  });

  it("decides a parked feedback loop over HTTP before submit finishes", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const agent = feedbackAgent(gate);
    const { store, manager, base, close } = await setup(agent);
    try {
      const started = await manager.startRun({
        owner: LOCAL_OWNER,
        pipeline: pipelinePath("feedback-loop-wait-human"),
        task: SAMPLE_TASK,
        projectRoot: FIXTURES_ROOT,
      });
      expect(started.ok).toBe(true);
      if (!started.ok) return;
      await poll(async () => (await store.readRun(LOCAL_OWNER, started.runId)).waiting_kind === "feedback_loop_decision");
      const startedAt = Date.now();
      const decide = await fetch(`${base}/api/runs/${started.runId}/stages/review/feedback-decision`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ decision: "continue" }),
      });
      expect(decide.status).toBe(202);
      expect(Date.now() - startedAt).toBeLessThan(1_000);
      expect(await decide.json()).toMatchObject({ ok: true, effect: "continued" });
      expect((await store.readRun(LOCAL_OWNER, started.runId)).stages.find((stage) => stage.stage_id === "submit")?.status).not.toBe("succeeded");
      release();
      await poll(async () => (await store.readRun(LOCAL_OWNER, started.runId)).status === "succeeded");
      const detail = await store.readRun(LOCAL_OWNER, started.runId);
      expect(detail.stages.find((stage) => stage.stage_id === "review")?.status).toBe("succeeded");
      expect(detail.stages.find((stage) => stage.stage_id === "submit")?.status).toBe("succeeded");
    } finally {
      release();
      await close();
    }
  });

  it("cancels a live stage promptly and the stage is interrupted", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { store, manager, base, close } = await setup(blockOn(gate));
    try {
      const started = await manager.startRun({
        owner: LOCAL_OWNER,
        pipeline: SINGLE_PIPELINE,
        task: SAMPLE_TASK,
        projectRoot: FIXTURES_ROOT,
      });
      expect(started.ok).toBe(true);
      if (!started.ok) return;
      await poll(async () => (await store.readRun(LOCAL_OWNER, started.runId)).stages[0]?.status === "running");
      const startedAt = Date.now();
      const cancel = await fetch(`${base}/api/runs/${started.runId}/cancel`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ reason: "stop now" }),
      });
      expect(cancel.status).toBe(202);
      expect(Date.now() - startedAt).toBeLessThan(1_000);
      expect(await cancel.json()).toMatchObject({ ok: true, runId: started.runId });
      const detail = await store.readRun(LOCAL_OWNER, started.runId);
      expect(detail.status).toBe("cancelled");
      expect(detail.stages[0]?.status).toBe("failed");
      release();
      await started.done;
      const after = await store.readRun(LOCAL_OWNER, started.runId);
      expect(after.status).toBe("cancelled");
      expect(after.stages[0]?.status).toBe("failed");
    } finally {
      release();
      await close();
    }
  });

  it("restarts a running next run without waiting for it or duplicating the attempt", async () => {
    let releaseSecond!: () => void;
    const second = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    let releaseFirst!: () => void;
    const first = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let opens = 0;
    const agent = blockByOpen(() => {
      opens += 1;
      return opens === 1 ? first : second;
    });
    const root = await mkdtemp(path.join(tmpdir(), "sf-next-boot-"));
    roots.push(root);
    const store = createRunStore({ rootDir: root });
    const firstManager = new RunManager({
      entryOwner: LOCAL_OWNER,
      agent,
      store,
      cwd: FIXTURES_ROOT,
      executionMode: "inprocess",
      maxActiveStagesPerRun: 4,
      engine: "next",
    });
    try {
      const started = await firstManager.startRun({
        owner: LOCAL_OWNER,
        pipeline: SINGLE_PIPELINE,
        task: SAMPLE_TASK,
        projectRoot: FIXTURES_ROOT,
      });
      expect(started.ok).toBe(true);
      if (!started.ok) return;
      await poll(async () => (await store.readRun(LOCAL_OWNER, started.runId)).stages[0]?.status === "running");
      const meta = await store.readRunMeta(LOCAL_OWNER, started.runId);
      await store.createRun({
        runId: "bad-next-load",
        pipelineId: meta.pipeline_id,
        taskYaml: await store.readTaskYaml(LOCAL_OWNER, started.runId),
        catalogRevision: null,
        ...(meta.pipeline_dag !== undefined ? { pipelineDag: meta.pipeline_dag } : {}),
        pipelinePath: path.join(root, "missing.pipeline.yaml"),
        projectRoot: FIXTURES_ROOT,
        status: "running",
        engine: "next",
      owner: LOCAL_OWNER,
      });
      firstManager.dropNextEngineLoops();
      const restarted = new RunManager({
        entryOwner: LOCAL_OWNER,
        agent,
        store,
        cwd: FIXTURES_ROOT,
        executionMode: "inprocess",
        maxActiveStagesPerRun: 4,
        engine: "next",
      });
      const reconciled = await restarted.reconcileOrphanedStages();
      expect(reconciled.reconciled.some((row) => row.runId === started.runId)).toBe(false);
      const startedAt = Date.now();
      await restarted.resumeNextEngineRuns();
      expect(Date.now() - startedAt).toBeLessThan(1_000);
      expect((await store.readRun(LOCAL_OWNER, started.runId)).status).toBe("running");
      expect(restarted.getActiveCount()).toBeGreaterThanOrEqual(1);
      expect((await restarted.resumeStalledSchedules()).some((row) => row.runId === started.runId)).toBe(false);
      releaseSecond();
      await poll(async () => (await store.readRun(LOCAL_OWNER, started.runId)).status === "succeeded");
      releaseFirst();
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(await store.listStageExecutions(LOCAL_OWNER, started.runId, "clarify")).toHaveLength(1);
      expect((await store.readRun(LOCAL_OWNER, started.runId)).status).toBe("succeeded");
      expect((await store.readRunMeta(LOCAL_OWNER, "bad-next-load")).status).toBe("running");
    } finally {
      releaseFirst();
      releaseSecond();
    }
  });

  it("keeps engine=current when SF_ENGINE is unset", async () => {
    await withEnv({ SF_ENGINE: undefined }, async () => {
      const root = await mkdtemp(path.join(tmpdir(), "sf-next-current-"));
      roots.push(root);
      const store = createRunStore({ rootDir: root });
      const manager = new RunManager({
        entryOwner: LOCAL_OWNER,
        agent: stageKeyedAgent({ clarify: [{ type: "emit", envelope: okEnvelope("clarify") }] }),
        store,
        cwd: FIXTURES_ROOT,
        executionMode: "inprocess",
        maxActiveStagesPerRun: 4,
      });
      const started = await manager.startRun({
        owner: LOCAL_OWNER,
        pipeline: SINGLE_PIPELINE,
        task: SAMPLE_TASK,
        projectRoot: FIXTURES_ROOT,
      });
      expect(started.ok).toBe(true);
      if (!started.ok) return;
      expect((await started.done)?.outcome).toBe("succeeded");
      expect((await store.readRunMeta(LOCAL_OWNER, started.runId)).engine).toBe("current");
    });
  });
});

function setup(agent: StagePort) {
  return (async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-next-op-"));
    roots.push(root);
    const store = createRunStore({ rootDir: root });
    const manager = new RunManager({
      entryOwner: LOCAL_OWNER,
      agent,
      store,
      cwd: FIXTURES_ROOT,
      executionMode: "inprocess",
      maxActiveStagesPerRun: 4,
      engine: "next",
    });
    const server = await listen(manager, store, FIXTURES_ROOT);
    return { store, manager, ...server };
  })();
}

function countingGate(gate: Promise<void>): StagePort {
  let opens = 0;
  return {
    openStage(input) {
      opens += 1;
      const behavior = opens === 1
        ? scriptedFakeAgent([{ type: "throw", message: stageTimeoutReason(1000) }])
        : scriptedFakeAgent([{ type: "emit", envelope: okEnvelope("clarify") }]);
      const handle = behavior.openStage(input);
      if (opens === 1) return handle;
      return {
        stageId: handle.stageId,
        async next() {
          await gate;
          return handle.next();
        },
        deliverAnswer: (answer: OpaqueAnswer) => handle.deliverAnswer(answer),
        close: (options) => handle.close(options),
      };
    },
  };
}

function blockOn(gate: Promise<void>): StagePort {
  return {
    openStage(input) {
      return {
        stageId: input.stageId ?? input.stage.id,
        async next() {
          await gate;
          return { status: "completed", result: { ok: true, envelope: okEnvelope("clarify") } };
        },
        deliverAnswer() {},
        async close() {},
      };
    },
  };
}

function blockByOpen(gateFor: () => Promise<void>): StagePort {
  return {
    openStage(input) {
      const gate = gateFor();
      return {
        stageId: input.stageId ?? input.stage.id,
        async next() {
          await gate;
          return { status: "completed", result: { ok: true, envelope: okEnvelope("clarify") } };
        },
        deliverAnswer() {},
        async close() {},
      };
    },
  };
}

function holdUntilFailed(): {
  agent: StagePort;
  watch: (store: ReturnType<typeof createRunStore>, runId: string) => void;
  stop: () => void;
} {
  let stopped = false;
  let store: ReturnType<typeof createRunStore> | undefined;
  let runId = "";
  return {
    watch(nextStore, nextRunId) {
      store = nextStore;
      runId = nextRunId;
    },
    stop() {
      stopped = true;
    },
    agent: {
      openStage(input) {
        return {
          stageId: input.stageId ?? input.stage.id,
          async next() {
            const deadline = Date.now() + 20_000;
            while (!stopped && Date.now() < deadline) {
              if (store !== undefined && runId !== "") {
                const detail = await store.readRun(LOCAL_OWNER, runId);
                if (detail.stages.some((stage) => stage.status === "failed")) break;
              }
              await new Promise((resolve) => setTimeout(resolve, 20));
            }
            return { status: "completed", result: { ok: false, reason: "abandoned" } };
          },
          deliverAnswer() {},
          async close() {},
        };
      },
    },
  };
}

function feedbackAgent(gate: Promise<void>): StagePort {
  const script = stageKeyedAgent({
    plan: [{ type: "emit", envelope: okEnvelope("plan") }],
    implement: [
      { type: "emit", envelope: okEnvelope("implement") },
      { type: "emit", envelope: okEnvelope("implement-2") },
    ],
    review: [
      { type: "emit", envelope: okEnvelope("review", { feedback_loop: { action: "send_back", target: "implement" } }) },
      { type: "emit", envelope: okEnvelope("review-2", { feedback_loop: { action: "send_back", target: "implement" } }) },
    ],
    submit: [{ type: "emit", envelope: okEnvelope("submit") }],
  });
  return {
    openStage(input: StageRunInput) {
      const handle = script.openStage(input);
      if ((input.stageId ?? input.stage.id) !== "submit") return handle;
      return delayHandle(handle, gate);
    },
  };
}

function delayHandle(handle: StageHandle, gate: Promise<void>): StageHandle {
  return {
    stageId: handle.stageId,
    async next() {
      await gate;
      return handle.next();
    },
    deliverAnswer: (answer) => handle.deliverAnswer(answer),
    close: (options) => handle.close(options),
  };
}

async function poll(check: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("timed out waiting for the next-engine run");
}

async function showRun(store: ReturnType<typeof createRunStore>, runId: string) {
  const lines: string[] = [];
  const code = await runRunsCommand(["show", "--run", runId, "--json"], {
    cwd: FIXTURES_ROOT,
    store,
    io: { log: (line) => lines.push(line), error: (line) => lines.push(line) },
  });
  expect(code).toBe(0);
  return JSON.parse(lines.join("\n")) as { stages: Array<{ stage_id: string; status: string }> };
}

async function readGetRun(manager: RunManager, store: ReturnType<typeof createRunStore>, runId: string) {
  const tools: Array<{ name: string; inputSchema?: ZodType; handler: (args: unknown) => Promise<{ content?: Array<{ text?: string }> }> }> = [];
  const deps: McpToolDeps = { manager, store, cwd: FIXTURES_ROOT };
  registerCatalogTools({
    registerTool(name: string, config: { inputSchema?: ZodType }, handler: (args: unknown) => Promise<{ content?: Array<{ text?: string }> }>) {
      tools.push({ name, inputSchema: config.inputSchema, handler });
    },
  } as never, deps);
  const tool = tools.find((item) => item.name === "get_run");
  if (tool === undefined) throw new Error("get_run was not registered");
  const parsed = tool.inputSchema?.safeParse({ runId });
  if (parsed === undefined || !parsed.success) throw new Error("get_run args were rejected");
  const result = await runWithOwner(LOCAL_OWNER, () => tool.handler(parsed.data));
  return JSON.parse(result.content?.[0]?.text ?? "{}") as { stages: Array<{ stage_id: string; status: string }> };
}

function listen(manager: RunManager, store: ReturnType<typeof createRunStore>, cwd: string) {
  const auditLog = createLogger({ level: "error" });
  const json: Json = (res, status, body) => {
    const payload = JSON.stringify(body);
    res.writeHead(status, { "content-type": "application/json" });
    res.end(payload);
  };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    void runWithOwner(LOCAL_OWNER, async () => {
      if (await handleRunControlRoutes(req, req.method ?? "GET", url.pathname, url, { store, manager, cwd, auditLog }, res, json)) return;
      if (await handleRunReadRoutes(req.method ?? "GET", url.pathname, url, { store }, res, json)) return;
      res.writeHead(404);
      res.end();
    }).catch((error: unknown) => {
      res.writeHead(500);
      res.end(error instanceof Error ? error.message : String(error));
    });
  });
  return new Promise<{ base: string; close: () => Promise<void> }>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as AddressInfo;
      resolve({
        base: `http://127.0.0.1:${address.port}`,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}
