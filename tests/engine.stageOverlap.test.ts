import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { scriptedFakeAgent, type FakeAgentBehavior } from "../src/agent/fakeAgent.js";
import type { StagePort } from "../src/agent/port.js";
import { stageTimeoutReason } from "../src/agent/stageTimeout.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import { createRunStore } from "../src/runstore/createStore.js";
import { attemptSessionPath } from "../src/runstore/workspaceLayout.js";
import {
  ENGINE_SHADOW_ENV,
  engineShadowDone,
  resetEngineShadowForTests,
} from "../src/runtime/engineShadow.js";
import { runPipeline } from "../src/runtime/pipelineRunner.js";
import { RunManager } from "../src/runtime/runManager.js";
import { MAX_ACTIVE_STAGES_PER_RUN_ENV } from "../src/runtime/stageConcurrency.js";
import { okEnvelope } from "./helpers/envelopes.js";
import { FIXTURES_ROOT, pipelinePath, SAMPLE_TASK } from "./helpers/fixturePaths.js";
import { withEnv } from "./helpers/withEnv.js";

const roots: string[] = [];

afterEach(async () => {
  resetEngineShadowForTests();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const FANOUT = pipelinePath("parallel-track-fanout");
const FANOUT_SIBLINGS = ["improve-a", "improve-b", "improve-c"];
const CLONES = ["handle-item~1", "handle-item~2", "handle-item~3"];

const emitItems: FakeAgentBehavior = {
  type: "emit",
  envelope: okEnvelope("emitted", {
    payload: { items: [1, 2, 3].map((n) => ({ id: `i-${n}`, title: `item ${n}` })) },
  }),
};

/**
 * Each sibling waits until `together` of them are running, so a scheduler that starts fewer at once fails the run.
 * `peak` is the most that were ever running; the short hold gives one over the limit time to show up.
 */
function barrierAgent(siblings: string[], together: number, first: Record<string, FakeAgentBehavior> = {}) {
  let running = 0;
  let arrived = 0;
  let peak = 0;
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  const used = new Set<string>();
  const agent: StagePort = {
    openStage(input) {
      const id = input.stageId ?? input.stage.id;
      const scripted = used.has(id) ? undefined : first[id];
      used.add(id);
      const payload = id.startsWith("handle-item~") ? { id } : {};
      const handle = scriptedFakeAgent([
        scripted ?? { type: "emit", envelope: okEnvelope(id, { payload }) },
      ]).openStage(input);
      if (!siblings.includes(id)) return handle;
      return {
        stageId: handle.stageId,
        async next() {
          running += 1;
          arrived += 1;
          peak = Math.max(peak, running);
          if (arrived >= together) open();
          let timer: NodeJS.Timeout | undefined;
          const met = await Promise.race([
            opened.then(() => true),
            new Promise<boolean>((resolve) => {
              timer = setTimeout(() => resolve(false), 3_000);
            }),
          ]);
          clearTimeout(timer);
          if (!met) {
            running -= 1;
            return { status: "completed", result: { ok: false, reason: "siblings never ran together" } };
          }
          await new Promise((resolve) => setTimeout(resolve, 100));
          running -= 1;
          return handle.next();
        },
        deliverAnswer: (answer) => handle.deliverAnswer(answer),
        close: (options) => handle.close(options),
      };
    },
  };
  return { agent, peak: () => peak };
}

async function newStore() {
  const root = await mkdtemp(path.join(tmpdir(), "sf-overlap-"));
  roots.push(root);
  return createRunStore({ rootDir: root });
}

function newManager(
  engine: "current" | "next",
  agent: StagePort,
  store: ReturnType<typeof createRunStore>,
  limit?: number,
) {
  return new RunManager({
    entryOwner: LOCAL_OWNER,
    agent,
    store,
    cwd: FIXTURES_ROOT,
    executionMode: "inprocess",
    engine,
    ...(limit !== undefined ? { maxActiveStagesPerRun: limit } : {}),
  });
}

async function start(manager: RunManager, pipeline: string) {
  const started = await manager.startRun({
    owner: LOCAL_OWNER,
    pipeline,
    task: SAMPLE_TASK,
    projectRoot: FIXTURES_ROOT,
  });
  if (!started.ok) throw new Error(started.reason);
  return started;
}

/** Waits on the stages too: a resumed run on the next engine can read "succeeded" before they have run. */
async function waitForSuccess(store: ReturnType<typeof createRunStore>, runId: string): Promise<void> {
  const deadline = Date.now() + 20_000;
  let seen = "";
  while (Date.now() < deadline) {
    const run = await store.readRun(LOCAL_OWNER, runId);
    if (run.status === "succeeded" && run.stages.every((stage) => stage.status === "succeeded")) return;
    seen = `${run.status}: ${run.stages.map((stage) => `${stage.stage_id}=${stage.status}`).join(" ")}`;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`run did not succeed, last seen ${seen}`);
}

const unlimited = <T>(fn: () => Promise<T>) => withEnv({ [MAX_ACTIVE_STAGES_PER_RUN_ENV]: undefined }, fn);

describe.each(["current", "next"] as const)("stage overlap on the %s engine", (engine) => {
  it("starts stages that are ready together at once when no limit is set", () =>
    unlimited(async () => {
      const barrier = barrierAgent(FANOUT_SIBLINGS, 3);
      const manager = newManager(engine, barrier.agent, await newStore());
      const outcome = await (await start(manager, FANOUT)).done;
      expect(outcome, outcome?.reason).toMatchObject({ outcome: "succeeded" });
      expect(barrier.peak()).toBe(3);
    }), 30_000);

  it("starts parallel clones at once when no limit is set", () =>
    unlimited(async () => {
      const barrier = barrierAgent(CLONES, 3, { "emit-items": emitItems });
      const manager = newManager(engine, barrier.agent, await newStore());
      const outcome = await (await start(manager, pipelinePath("clone-chain-parallel"))).done;
      expect(outcome, outcome?.reason).toMatchObject({ outcome: "succeeded" });
      expect(barrier.peak()).toBe(3);
    }), 30_000);

  it("never runs more than 2 at once with a limit of 2", async () => {
    const barrier = barrierAgent(FANOUT_SIBLINGS, 2);
    const manager = newManager(engine, barrier.agent, await newStore(), 2);
    const outcome = await (await start(manager, FANOUT)).done;
    expect(outcome, outcome?.reason).toMatchObject({ outcome: "succeeded" });
    expect(barrier.peak()).toBe(2);
  }, 30_000);

  it("never runs more than 2 parallel clones at once with a limit of 2", async () => {
    const barrier = barrierAgent(CLONES, 2, { "emit-items": emitItems });
    const manager = newManager(engine, barrier.agent, await newStore(), 2);
    const outcome = await (await start(manager, pipelinePath("clone-chain-parallel"))).done;
    expect(outcome, outcome?.reason).toMatchObject({ outcome: "succeeded" });
    expect(barrier.peak()).toBe(2);
  }, 30_000);

  it("keeps a limit of 2 after a retry by a new Host", async () => {
    const barrier = barrierAgent(FANOUT_SIBLINGS, 2, { recon: { type: "throw", message: "scripted failure" } });
    const store = await newStore();
    const started = await start(newManager(engine, barrier.agent, store, 2), FANOUT);
    expect((await started.done)?.outcome).toBe("failed");
    const retried = await newManager(engine, barrier.agent, store, 2).retryStage(started.runId, "recon");
    expect(retried.ok, JSON.stringify(retried)).toBe(true);
    await waitForSuccess(store, started.runId);
    expect(barrier.peak()).toBe(2);
  }, 30_000);

  it.each([0, -1, Number.NaN, 2.5])("accepts a maxActiveStagesPerRun of %s from runPipeline", (limit) =>
    unlimited(async () => {
      const barrier = barrierAgent(FANOUT_SIBLINGS, 3);
      const result = await runPipeline({
        owner: LOCAL_OWNER,
        agent: barrier.agent,
        store: await newStore(),
        taskPath: SAMPLE_TASK,
        pipeline: FANOUT,
        cwd: FIXTURES_ROOT,
        executionMode: "inprocess",
        maxActiveStagesPerRun: limit,
        engine,
      });
      expect(result, result.reason).toMatchObject({ outcome: "succeeded" });
      expect(barrier.peak()).toBe(3);
    }), 30_000);

  it("rounds a fractional RunManager limit up", async () => {
    const barrier = barrierAgent(FANOUT_SIBLINGS, 3);
    const manager = newManager(engine, barrier.agent, await newStore(), 2.5);
    const outcome = await (await start(manager, FANOUT)).done;
    expect(outcome, outcome?.reason).toMatchObject({ outcome: "succeeded" });
    expect(barrier.peak()).toBe(3);
  }, 30_000);

  it("still starts them at once after a retry by a new Host", () =>
    unlimited(async () => {
      const barrier = barrierAgent(FANOUT_SIBLINGS, 3, { recon: { type: "throw", message: "scripted failure" } });
      const store = await newStore();
      const started = await start(newManager(engine, barrier.agent, store), FANOUT);
      expect((await started.done)?.outcome).toBe("failed");
      const retried = await newManager(engine, barrier.agent, store).retryStage(started.runId, "recon");
      expect(retried.ok, JSON.stringify(retried)).toBe(true);
      await waitForSuccess(store, started.runId);
      expect(barrier.peak()).toBe(3);
    }), 30_000);

  it("still starts them at once after a resume of a timed-out stage", () =>
    unlimited(async () => {
      const barrier = barrierAgent(FANOUT_SIBLINGS, 3, {
        recon: { type: "throw", message: stageTimeoutReason(1000) },
      });
      const store = await newStore();
      const started = await start(newManager(engine, barrier.agent, store), FANOUT);
      expect((await started.done)?.outcome).toBe("failed");
      const sessionFile = attemptSessionPath(store.getWorkspaceDir(started.runId), "recon", 1);
      await mkdir(path.dirname(sessionFile), { recursive: true });
      await writeFile(sessionFile, "{\"role\":\"assistant\",\"text\":\"partial\"}\n");
      const resumed = await newManager(engine, barrier.agent, store).resumeTimedOutStage(started.runId, "recon");
      expect(resumed.ok, JSON.stringify(resumed)).toBe(true);
      await waitForSuccess(store, started.runId);
      expect(barrier.peak()).toBe(3);
    }), 30_000);

  it("starts them at once for a run started without a RunManager", () =>
    unlimited(async () => {
      const barrier = barrierAgent(FANOUT_SIBLINGS, 3);
      const result = await runPipeline({
        owner: LOCAL_OWNER,
        agent: barrier.agent,
        store: await newStore(),
        taskPath: SAMPLE_TASK,
        pipeline: FANOUT,
        cwd: FIXTURES_ROOT,
        executionMode: "inprocess",
        engine,
      });
      expect(result, result.reason).toMatchObject({ outcome: "succeeded" });
      expect(barrier.peak()).toBe(3);
    }), 30_000);
});

describe("engine shadow with no stage limit", () => {
  it("runs the next engine beside the current one and agrees", () =>
    withEnv({ [MAX_ACTIVE_STAGES_PER_RUN_ENV]: undefined, [ENGINE_SHADOW_ENV]: "1" }, async () => {
      const barrier = barrierAgent(FANOUT_SIBLINGS, 3);
      const manager = newManager("current", barrier.agent, await newStore());
      const started = await start(manager, FANOUT);
      expect((await started.done)?.outcome).toBe("succeeded");
      const report = await engineShadowDone(started.runId);
      expect(report?.outcome, JSON.stringify(report)).toBe("agree");
    }), 30_000);
});
