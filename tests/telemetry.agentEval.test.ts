import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect } from "vitest";
import { it } from "./helpers/localOwnerIt.js";
import { AgentChatController } from "../src/agents/chatTurn.js";
import { EvalGateRegistry } from "../src/agents/evalGate.js";
import type { ConversationBackend } from "../src/agents/sessions.js";
import { EvalConsumerRegistry } from "../src/evals/consumer/evalConsumerRegistry.js";
import { FakeEngine } from "../src/evals/engine/index.js";
import { EvalRunManager, type EvalRunManagerDeps } from "../src/evals/manager.js";
import { createAgentCaseRunner, type AgentRunnerHost } from "../src/evals/runner/agentCaseRunner.js";
import { createEvalCaseRunner } from "../src/evals/runner/caseRunner.js";
import { FakeAgentBackend } from "../src/evals/runner/FakeAgentBackend.js";
import type { StageCaseRunner } from "../src/evals/runner/stageCaseRunner.js";
import type { EvalEngine, RunCaseResult } from "../src/evals/types.js";
import { createRunStore } from "../src/runstore/createStore.js";
import type { RunStore } from "../src/runstore/port.js";
import { createTelemetryConsent } from "../src/telemetry/consent.js";
import {
  createTelemetryEmitter,
  installHostTelemetry,
  uninstallHostTelemetry,
  type TelemetryEmitter,
} from "../src/telemetry/emitter.js";
import { readTelemetryEnvSnapshot, resetTelemetryEnvSnapshotForTests, setTelemetryEnvSnapshotForTests } from "../src/telemetry/envSnapshot.js";
import { createFakeTelemetrySink, type FakeTelemetrySink } from "../src/telemetry/fakeSink.js";
import { agentInput, agentsFixture, scriptedBackend, type AgentsFixture } from "./helpers/agentsHarness.js";
import { FIXTURES_ROOT } from "./helpers/fixturePaths.js";

const USER = "PLANTED_USER_PROMPT_q7m2";
const ASSISTANT = "PLANTED_ASSISTANT_REPLY_q7m2";
const DATASET = "PLANTED_DATASET_CASE_q7m2";
const GRADER = "PLANTED_GRADER_TEXT_q7m2";
const BACKEND = "PLANTED_BACKEND_MESSAGE_q7m2";
const GUARDRAIL = "PLANTED_GUARDRAIL_BODY_q7m2";
const PROVIDER_STOP = "PLANTED_PROVIDER_STOP_q7m2 check your key";
const HOST_STOPPED = "Host stopped while the run was in progress";
const ENGINE_CRASH = "fake engine failed after 0 results";

const PLANTED = [USER, ASSISTANT, DATASET, GRADER, BACKEND, GUARDRAIL, PROVIDER_STOP, HOST_STOPPED, ENGINE_CRASH];

const EVAL_REL = "evals/review.eval.yaml";

const fixtures: AgentsFixture[] = [];
const dirs: string[] = [];
let emitter: TelemetryEmitter | undefined;

afterEach(async () => {
  if (emitter) {
    uninstallHostTelemetry(emitter);
    emitter.dispose();
    emitter = undefined;
  }
  resetTelemetryEnvSnapshotForTests();
  await Promise.all(fixtures.splice(0).map((fixture) => fixture.cleanup()));
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

beforeEach(() => {
  setTelemetryEnvSnapshotForTests({});
});

function useEmitter(next: TelemetryEmitter): TelemetryEmitter {
  if (emitter) {
    uninstallHostTelemetry(emitter);
    emitter.dispose();
  }
  installHostTelemetry(next);
  emitter = next;
  return next;
}

function throwingEmitter(): TelemetryEmitter {
  return {
    emit() {
      throw new Error(`telemetry emitter exploded ${BACKEND}`);
    },
    async flush() {},
    async shutdown() {},
    dispose() {},
    recent() {
      return [];
    },
    clearQueue() {},
  };
}

function installConsent(home: string, sink: FakeTelemetrySink = createFakeTelemetrySink()) {
  const consent = () => createTelemetryConsent({ homeDir: home, snapshot: readTelemetryEnvSnapshot() });
  const installed = useEmitter(
    createTelemetryEmitter({
      sink,
      consentState: () => {
        const state = consent().getState();
        return {
          enabled: state.enabled,
          decision: state.forcedOn || state.decidedAt === null ? null : state.decidedAt,
        };
      },
    }),
  );
  return {
    sink,
    emitter: installed,
    enable() {
      consent().setEnabled(true);
    },
  };
}

function dumped(sink: FakeTelemetrySink, current: TelemetryEmitter): string {
  return JSON.stringify({ events: sink.events, recent: current.recent() });
}

function assertNoPlanted(sink: FakeTelemetrySink, current: TelemetryEmitter): void {
  const text = dumped(sink, current);
  for (const planted of PLANTED) expect(text).not.toContain(planted);
}

async function enabledAgent(overrides: Record<string, unknown> = {}) {
  const fixture = await agentsFixture();
  fixtures.push(fixture);
  await fixture.service.create(fixture.project, agentInput("helper", overrides), { source: "console" });
  await fixture.service.setEnabled(fixture.project, "helper", true, { source: "console" });
  return fixture;
}

async function waitFor(ready: () => boolean): Promise<void> {
  const started = Date.now();
  while (!ready()) {
    if (Date.now() - started > 2_000) throw new Error("timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("agent_turn_finished", () => {
  it("emits one event per finished project-agent turn and no transcript text", async () => {
    const fixture = await enabledAgent();
    const telemetry = installConsent(fixture.home);
    telemetry.enable();
    const chat = new AgentChatController({
      service: fixture.service,
      backend: scriptedBackend(() => ASSISTANT),
    });
    const first = await chat.send({ projectRoot: fixture.project, agentId: "helper", text: USER });
    const second = await chat.send({
      projectRoot: fixture.project,
      agentId: "helper",
      sessionId: first.session.id,
      text: "again",
    });
    expect(second.turns.map((turn) => turn.status)).toEqual(["succeeded", "succeeded"]);
    await telemetry.emitter.flush();
    expect(telemetry.sink.events).toEqual([
      { name: "agent_turn_finished", properties: { status: "succeeded" } },
      { name: "agent_turn_finished", properties: { status: "succeeded" } },
    ]);
    assertNoPlanted(telemetry.sink, telemetry.emitter);
  });

  it("records a coarse failure code and a cancellation", async () => {
    const fixture = await enabledAgent({ guardrails: { block_patterns: ["internal-only"] } });
    const telemetry = installConsent(fixture.home);
    telemetry.enable();
    const blocked = new AgentChatController({
      service: fixture.service,
      backend: scriptedBackend(() => `this is internal-only ${GUARDRAIL}`),
    });
    await expect(
      blocked.send({ projectRoot: fixture.project, agentId: "helper", text: USER }),
    ).rejects.toMatchObject({ code: "agent.guardrail_blocked" });

    let release: () => void = () => undefined;
    let backendWaiting = false;
    const chat = new AgentChatController({
      service: fixture.service,
      backend: {
        id: "pi",
        async complete(input) {
          input.onDelta(ASSISTANT);
          backendWaiting = true;
          await new Promise<void>((resolve) => {
            const done = (): void => resolve();
            release = done;
            if (input.signal.aborted) done();
            else input.signal.addEventListener("abort", done, { once: true });
          });
          return { text: ASSISTANT };
        },
      } satisfies ConversationBackend,
    });
    let sessionId = "";
    const pending = chat.send({
      projectRoot: fixture.project,
      agentId: "helper",
      text: USER,
      onSessionOpened: (id) => {
        sessionId = id;
      },
    });
    await waitFor(() => backendWaiting && sessionId !== "");
    expect(chat.stop(sessionId)).toBe(true);
    const cancelled = await pending;
    expect(cancelled.turns[0]).toMatchObject({ status: "cancelled" });
    release();

    await telemetry.emitter.flush();
    expect(telemetry.sink.events).toEqual([
      { name: "agent_turn_finished", properties: { status: "failed", error_code: "agent.guardrail_blocked" } },
      { name: "agent_turn_finished", properties: { status: "cancelled" } },
    ]);
    assertNoPlanted(telemetry.sink, telemetry.emitter);
  });

  it("omits an error code that is not on the coarse list", async () => {
    const fixture = await enabledAgent();
    const telemetry = installConsent(fixture.home);
    telemetry.enable();
    const chat = new AgentChatController({
      service: fixture.service,
      backend: {
        id: "pi",
        async complete() {
          throw new Error(`provider down ${BACKEND}`);
        },
      },
    });
    await expect(chat.send({ projectRoot: fixture.project, agentId: "helper", text: USER })).rejects.toThrow(BACKEND);
    await telemetry.emitter.flush();
    expect(telemetry.sink.events).toEqual([{ name: "agent_turn_finished", properties: { status: "failed" } }]);
    assertNoPlanted(telemetry.sink, telemetry.emitter);
  });

  it("does not emit for an eval session turn", async () => {
    const fixture = await enabledAgent();
    const telemetry = installConsent(fixture.home);
    telemetry.enable();
    const chat = new AgentChatController({
      service: fixture.service,
      backend: scriptedBackend(() => ASSISTANT),
    });
    const session = await fixture.service.openSession(fixture.project, "helper", { source: "eval", eval: {} });
    const detail = await chat.send({
      projectRoot: fixture.project,
      agentId: "helper",
      sessionId: session.id,
      text: USER,
      source: "eval",
    });
    expect(detail.session.source).toBe("eval");
    expect(detail.turns[0]?.status).toBe("succeeded");
    await telemetry.emitter.flush();
    expect(telemetry.sink.events).toEqual([]);
    assertNoPlanted(telemetry.sink, telemetry.emitter);
  });

  it("emits nothing while consent is off", async () => {
    const fixture = await enabledAgent();
    const telemetry = installConsent(fixture.home);
    const chat = new AgentChatController({
      service: fixture.service,
      backend: scriptedBackend(() => ASSISTANT),
    });
    const detail = await chat.send({ projectRoot: fixture.project, agentId: "helper", text: USER });
    expect(detail.turns[0]?.status).toBe("succeeded");
    await telemetry.emitter.flush();
    expect(telemetry.sink.events).toEqual([]);
    expect(telemetry.emitter.recent()).toEqual([]);
  });

  it("keeps the turn result when the sink or the emitter throws", async () => {
    const fixture = await enabledAgent();
    const sink = createFakeTelemetrySink();
    sink.fail(new Error(`sink exploded ${BACKEND}`));
    const telemetry = installConsent(fixture.home, sink);
    telemetry.enable();
    const chat = new AgentChatController({
      service: fixture.service,
      backend: scriptedBackend(() => ASSISTANT),
    });
    const first = await chat.send({ projectRoot: fixture.project, agentId: "helper", text: USER });
    expect(first.turns[0]).toMatchObject({ status: "succeeded" });
    await expect(telemetry.emitter.flush()).resolves.toBeUndefined();
    expect((await fixture.service.getSession(fixture.project, first.session.id)).turns[0]).toMatchObject({
      status: "succeeded",
    });

    useEmitter(throwingEmitter());
    const second = await chat.send({
      projectRoot: fixture.project,
      agentId: "helper",
      sessionId: first.session.id,
      text: USER,
    });
    expect(second.turns.map((turn) => turn.status)).toEqual(["succeeded", "succeeded"]);
  });
});

type StageWorld = {
  root: string;
  storeRoot: string;
  store: RunStore;
  telemetry: ReturnType<typeof installConsent>;
};

async function stageWorld(sink?: FakeTelemetrySink): Promise<StageWorld> {
  const root = await mkdtemp(path.join(tmpdir(), "sf-telemetry-eval-"));
  const storeRoot = await mkdtemp(path.join(tmpdir(), "sf-telemetry-eval-store-"));
  dirs.push(root, storeRoot);
  for (const dir of ["pipelines", "stages", "evals", "datasets"]) {
    await mkdir(path.join(root, dir), { recursive: true });
  }
  await cp(path.join(FIXTURES_ROOT, "pipelines", "feature-ship.pipeline.yaml"), path.join(root, "pipelines", "feature-ship.pipeline.yaml"));
  await cp(path.join(FIXTURES_ROOT, "stages", "review.yaml"), path.join(root, "stages", "review.yaml"));
  await writeFile(path.join(root, "stageflow.yaml"), "version: 1\ncatalog:\n  pipelines:\n    - pipelines\n  tasks: []\n");
  const store = createRunStore({ rootDir: storeRoot });
  return { root, storeRoot, store, telemetry: installConsent(storeRoot, sink) };
}

function stageEvalYaml(extra: { maxCost?: number; repeats?: number; grader?: string } = {}): string {
  return `version: 1
id: review
type: capability
target:
  kind: stage
  pipeline: ../pipelines/feature-ship.pipeline.yaml
  stage: review
dataset: ../datasets/review.dataset.jsonl
task:
  goal: Review the change.
defaults:
  repeats: ${extra.repeats ?? 1}
  pass_threshold: 0.5
  max_cost_usd: ${extra.maxCost ?? 5}
  concurrency: 1
graders:
  - id: verdict-ok
    type: field
    description: ${extra.grader ?? GRADER}
    checks:
      - { path: "payload.verdict", op: equals, value: ok }
`;
}

async function writeStageEval(root: string, text: string, cases = [DATASET]): Promise<void> {
  await writeFile(path.join(root, EVAL_REL), text);
  await writeFile(
    path.join(root, "datasets", "review.dataset.jsonl"),
    cases.map((diff, index) => JSON.stringify({ id: `c${index + 1}`, input: { diff } })).join("\n") + "\n",
  );
}

function fakeRunner(options: { costPerCase?: number; delayMs?: number; failAfter?: number; stopReason?: string } = {}) {
  const spend = new Map<string, number>();
  const cancelled = new Set<string>();
  const wakes = new Set<() => void>();
  const calls: string[] = [];
  let failures = 0;
  const runner: StageCaseRunner & { calls: string[] } = {
    calls,
    async runCase(plan, req): Promise<RunCaseResult> {
      calls.push(`${req.caseId}:${req.repeatIndex}`);
      if (cancelled.has(req.evalRunId)) return { ok: false, code: "EVAL_CANCELLED", message: "cancelled" };
      if (options.failAfter !== undefined && failures >= options.failAfter) {
        return { ok: false, code: "EVAL_AGENT_EMPTY_REPLY", message: options.stopReason ?? PROVIDER_STOP };
      }
      if (options.failAfter !== undefined) {
        failures += 1;
        return { ok: false, code: "EVAL_AGENT_EMPTY_REPLY", message: "empty" };
      }
      if ((spend.get(req.evalRunId) ?? 0) >= plan.maxCostUsd) {
        return { ok: false, code: "EVAL_BUDGET_EXCEEDED", message: "limit" };
      }
      if (options.delayMs) {
        await new Promise<void>((resolve) => {
          const done = (): void => {
            clearTimeout(timer);
            wakes.delete(done);
            resolve();
          };
          const timer = setTimeout(done, options.delayMs);
          wakes.add(done);
          if (cancelled.has(req.evalRunId)) done();
        });
        if (cancelled.has(req.evalRunId)) return { ok: false, code: "EVAL_CANCELLED", message: "cancelled" };
      }
      const cost = options.costPerCase ?? 0;
      spend.set(req.evalRunId, (spend.get(req.evalRunId) ?? 0) + cost);
      return {
        ok: true,
        stageRunId: `sr_${req.caseId}_${req.repeatIndex}`,
        output: { kind: "envelope", status: "success", summary: DATASET, payload: { verdict: "ok" }, artifacts: [] },
        latencyMs: 10,
        costUsd: cost,
        tokensIn: 5,
        tokensOut: 2,
      };
    },
    async cancelAll(evalRunId) {
      cancelled.add(evalRunId);
      for (const wake of [...wakes]) wake();
    },
    spend: (evalRunId) => spend.get(evalRunId) ?? 0,
    addSpend(evalRunId, usd) {
      spend.set(evalRunId, (spend.get(evalRunId) ?? 0) + usd);
    },
    stopReason: () =>
      options.failAfter !== undefined && failures >= options.failAfter ? options.stopReason ?? PROVIDER_STOP : undefined,
  };
  return runner;
}

function failingProgress(store: RunStore, error: Error): RunStore {
  const evals = new Proxy(store.evals, {
    get(target, prop, receiver) {
      if (prop === "updateEvalRunProgress") return () => Promise.reject(error);
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return new Proxy(store, {
    get(target, prop, receiver) {
      if (prop === "evals") return evals;
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

function makeManager(world: StageWorld, engine: EvalEngine, runner: StageCaseRunner, extra: Partial<EvalRunManagerDeps> = {}) {
  return new EvalRunManager({
    store: world.store,
    stageRunner: runner,
    engines: () => engine,
    engineName: "fake",
    stageflowVersion: "9.9.9",
    workDirRoot: path.join(world.storeRoot, "eval-runs"),
    ...extra,
  });
}

describe("eval_run_finished", () => {
  it("emits one event when a run completes, with no dataset or grader content", async () => {
    const world = await stageWorld();
    world.telemetry.enable();
    await writeStageEval(world.root, stageEvalYaml());
    const manager = makeManager(world, new FakeEngine(), fakeRunner());
    const { evalRunId } = await manager.start({ projectRoot: world.root, evalPath: EVAL_REL, startedVia: "cli" });
    const { run } = await manager.awaitFinished(evalRunId, 10_000);
    expect(run.status).toBe("completed");
    await world.telemetry.emitter.flush();
    expect(world.telemetry.sink.events).toEqual([{ name: "eval_run_finished", properties: { status: "completed" } }]);
    assertNoPlanted(world.telemetry.sink, world.telemetry.emitter);
  });

  it("maps cancelled, budget_stopped and failed, and keeps failure text out of the event", async () => {
    const cancelledWorld = await stageWorld();
    cancelledWorld.telemetry.enable();
    await writeStageEval(cancelledWorld.root, stageEvalYaml(), [DATASET, "c2", "c3", "c4"]);
    const slow = fakeRunner({ delayMs: 5_000 });
    const cancelling = makeManager(cancelledWorld, new FakeEngine(), slow);
    const started = await cancelling.start({ projectRoot: cancelledWorld.root, evalPath: EVAL_REL, startedVia: "console" });
    await waitFor(() => slow.calls.length > 0);
    expect(await cancelling.cancel(started.evalRunId)).toBe(true);
    const cancelled = await cancelling.awaitFinished(started.evalRunId, 10_000);
    expect(cancelled.run.status).toBe("cancelled");
    await cancelledWorld.telemetry.emitter.flush();

    const budgetWorld = await stageWorld();
    budgetWorld.telemetry.enable();
    await writeStageEval(budgetWorld.root, stageEvalYaml({ maxCost: 0.05, repeats: 2 }), [DATASET, "second", "third", "fourth"]);
    const budgeting = makeManager(budgetWorld, new FakeEngine(), fakeRunner({ costPerCase: 0.02 }));
    const budgetStarted = await budgeting.start({ projectRoot: budgetWorld.root, evalPath: EVAL_REL, startedVia: "cli" });
    const budget = await budgeting.awaitFinished(budgetStarted.evalRunId, 10_000);
    expect(budget.run.status).toBe("budget_stopped");
    await budgetWorld.telemetry.emitter.flush();

    const failedWorld = await stageWorld();
    failedWorld.telemetry.enable();
    await writeStageEval(failedWorld.root, stageEvalYaml());
    const failing = makeManager(failedWorld, new FakeEngine({ failEngineAfter: 0 }), fakeRunner());
    const failedStarted = await failing.start({ projectRoot: failedWorld.root, evalPath: EVAL_REL, startedVia: "mcp" });
    const failed = await failing.awaitFinished(failedStarted.evalRunId, 10_000);
    expect(failed.run.status).toBe("failed");
    expect(failed.run.statusReason).toBe(ENGINE_CRASH);
    await failedWorld.telemetry.emitter.flush();

    const stoppedWorld = await stageWorld();
    stoppedWorld.telemetry.enable();
    await writeStageEval(stoppedWorld.root, stageEvalYaml({ repeats: 2 }), [DATASET, "second", "third", "fourth"]);
    const stopping = makeManager(stoppedWorld, new FakeEngine(), fakeRunner({ failAfter: 2, stopReason: PROVIDER_STOP }));
    const stoppedStarted = await stopping.start({ projectRoot: stoppedWorld.root, evalPath: EVAL_REL, startedVia: "cli" });
    const stopped = await stopping.awaitFinished(stoppedStarted.evalRunId, 10_000);
    expect(stopped.run).toMatchObject({ status: "failed", statusReason: PROVIDER_STOP });
    await stoppedWorld.telemetry.emitter.flush();
    expect(cancelledWorld.telemetry.sink.events).toEqual([{ name: "eval_run_finished", properties: { status: "cancelled" } }]);
    expect(budgetWorld.telemetry.sink.events).toEqual([{ name: "eval_run_finished", properties: { status: "budget_stopped" } }]);
    expect(failedWorld.telemetry.sink.events).toEqual([
      { name: "eval_run_finished", properties: { status: "failed", error_code: "EVAL_ENGINE_ERROR" } },
    ]);
    expect(stoppedWorld.telemetry.sink.events).toEqual([{ name: "eval_run_finished", properties: { status: "failed" } }]);
    for (const world of [cancelledWorld, budgetWorld, failedWorld, stoppedWorld]) {
      assertNoPlanted(world.telemetry.sink, world.telemetry.emitter);
    }
  });

  it("emits one failed event per run recovered at boot, without the status reason", async () => {
    const world = await stageWorld();
    world.telemetry.enable();
    const mk = async (status: "queued" | "running", n: number) => {
      const row = await world.store.evals.createEvalRun(LOCAL_OWNER, {
        projectRoot: world.root,
        evalId: `e${n}`,
        evalPath: `evals/e${n}.eval.yaml`,
        evalHash: "h",
        targetKind: "stage",
        targetRef: { file: "stages/review.yaml" },
        targetVersionHash: "t",
        datasetPath: "datasets/d.jsonl",
        datasetHash: "d",
        config: { note: DATASET },
        configFingerprint: "abcd1234",
        configComponents: { grader: GRADER },
        status,
        repeats: 1,
        passThreshold: 0.8,
        maxCostUsd: 1,
        casesTotal: 2,
        resultsTotal: 2,
        engineName: "fake",
        engineVersion: "1",
        stageflowVersion: "9.9.9",
        startedVia: "cli",
      });
      return row.evalRunId;
    };
    await mk("queued", 1);
    await mk("running", 2);
    const manager = makeManager(world, new FakeEngine(), fakeRunner());
    expect(await manager.recoverOnBoot()).toHaveLength(2);
    await world.telemetry.emitter.flush();
    expect(world.telemetry.sink.events).toEqual([
      { name: "eval_run_finished", properties: { status: "failed" } },
      { name: "eval_run_finished", properties: { status: "failed" } },
    ]);
    assertNoPlanted(world.telemetry.sink, world.telemetry.emitter);
  });

  it("finishFailed carries a coarse error code and omits any other code", async () => {
    const coarseDetail = "PLANTED_FINISH_FAILED_COARSE_q7m2";
    const otherDetail = "PLANTED_FINISH_FAILED_OTHER_q7m2";

    const coarseWorld = await stageWorld();
    coarseWorld.telemetry.enable();
    await writeStageEval(coarseWorld.root, stageEvalYaml());
    const coarseError = Object.assign(new Error(coarseDetail), { code: "EVAL_ENGINE_ERROR" });
    const coarse = makeManager(coarseWorld, new FakeEngine(), fakeRunner(), {
      store: failingProgress(coarseWorld.store, coarseError),
    });
    const coarseStarted = await coarse.start({ projectRoot: coarseWorld.root, evalPath: EVAL_REL, startedVia: "cli" });
    const coarseRun = await coarse.awaitFinished(coarseStarted.evalRunId, 10_000);
    expect(coarseRun.run.status).toBe("failed");
    await coarseWorld.telemetry.emitter.flush();

    const otherWorld = await stageWorld();
    otherWorld.telemetry.enable();
    await writeStageEval(otherWorld.root, stageEvalYaml());
    const otherError = Object.assign(new Error(otherDetail), { code: "not_a_public_code" });
    const other = makeManager(otherWorld, new FakeEngine(), fakeRunner(), {
      store: failingProgress(otherWorld.store, otherError),
    });
    const otherStarted = await other.start({ projectRoot: otherWorld.root, evalPath: EVAL_REL, startedVia: "cli" });
    const otherRun = await other.awaitFinished(otherStarted.evalRunId, 10_000);
    expect(otherRun.run.status).toBe("failed");
    await otherWorld.telemetry.emitter.flush();

    expect(coarseWorld.telemetry.sink.events).toEqual([
      { name: "eval_run_finished", properties: { status: "failed", error_code: "EVAL_ENGINE_ERROR" } },
    ]);
    expect(otherWorld.telemetry.sink.events).toEqual([
      { name: "eval_run_finished", properties: { status: "failed" } },
    ]);
    expect(JSON.stringify(coarseWorld.telemetry.sink.events)).not.toContain(coarseDetail);
    expect(JSON.stringify(otherWorld.telemetry.sink.events)).not.toContain(otherDetail);
    expect(JSON.stringify(otherWorld.telemetry.sink.events)).not.toContain("not_a_public_code");
  });

  it("emits nothing while consent is off", async () => {
    const world = await stageWorld();
    await writeStageEval(world.root, stageEvalYaml());
    const manager = makeManager(world, new FakeEngine(), fakeRunner());
    const { evalRunId } = await manager.start({ projectRoot: world.root, evalPath: EVAL_REL, startedVia: "cli" });
    const { run } = await manager.awaitFinished(evalRunId, 10_000);
    expect(run.status).toBe("completed");
    await world.telemetry.emitter.flush();
    expect(world.telemetry.sink.events).toEqual([]);
    expect(world.telemetry.emitter.recent()).toEqual([]);
  });

  it("keeps the eval result when the sink or the emitter throws", async () => {
    const sink = createFakeTelemetrySink();
    sink.fail(new Error(`sink exploded ${BACKEND}`));
    const world = await stageWorld(sink);
    world.telemetry.enable();
    await writeStageEval(world.root, stageEvalYaml());
    const manager = makeManager(world, new FakeEngine(), fakeRunner());
    const { evalRunId } = await manager.start({ projectRoot: world.root, evalPath: EVAL_REL, startedVia: "cli" });
    const { run } = await manager.awaitFinished(evalRunId, 10_000);
    expect(run.status).toBe("completed");
    expect(run.statusReason).toBeNull();
    await expect(world.telemetry.emitter.flush()).resolves.toBeUndefined();
    expect((await world.store.evals.getEvalRun(LOCAL_OWNER, evalRunId))?.status).toBe("completed");

    useEmitter(throwingEmitter());
    const again = makeManager(world, new FakeEngine(), fakeRunner());
    const second = await again.start({ projectRoot: world.root, evalPath: EVAL_REL, startedVia: "cli" });
    const finished = await again.awaitFinished(second.evalRunId, 10_000);
    expect(finished.run).toMatchObject({ status: "completed", statusReason: null });
  });
});

describe("eval run turns", () => {
  it("emits eval_run_finished once and no agent_turn_finished for the eval session", async () => {
    const fixture = await enabledAgent();
    const telemetry = installConsent(fixture.home);
    telemetry.enable();
    await mkdir(path.join(fixture.project, "evals"), { recursive: true });
    await mkdir(path.join(fixture.project, "datasets"), { recursive: true });
    await writeFile(
      path.join(fixture.project, "evals", "helper.eval.yaml"),
      `version: 1
id: helper
type: capability
target:
  kind: agent
  agent: helper
dataset: ../datasets/helper.dataset.jsonl
defaults:
  repeats: 1
  pass_threshold: 0.5
  max_cost_usd: 2
  concurrency: 1
conversation:
  mode: script
  max_turns: 2
  tools: read_only
graders:
  - id: replied
    type: conversation_check
    description: ${GRADER}
    final_reply:
      - { op: not_empty }
`,
    );
    await writeFile(
      path.join(fixture.project, "datasets", "helper.dataset.jsonl"),
      `${JSON.stringify({ id: "c1", input: { script: [DATASET] } })}\n`,
    );
    const backend = new FakeAgentBackend([{ text: ASSISTANT, usage: { inputTokens: 3, outputTokens: 2, costUsd: 0.001 } }]);
    const evalGates = new EvalGateRegistry();
    const evalConsumers = new EvalConsumerRegistry();
    const chat = new AgentChatController({ service: fixture.service, backend, evalGates, evalConsumers });
    const host: AgentRunnerHost = { service: fixture.service, chat, evalGates, evalConsumers, backend };
    const stage: StageCaseRunner = {
      async runCase(): Promise<RunCaseResult> {
        throw new Error("stage runner should not run");
      },
      async cancelAll() {},
      spend: () => 0,
      addSpend() {},
    };
    const storeRoot = await mkdtemp(path.join(tmpdir(), "sf-telemetry-agent-eval-"));
    dirs.push(storeRoot);
    const store = createRunStore({ rootDir: storeRoot });
    const manager = new EvalRunManager({
      store,
      stageRunner: createEvalCaseRunner({ stage, agent: createAgentCaseRunner({ host: () => host }) }),
      agents: () => fixture.service,
      engines: () => new FakeEngine(),
      engineName: "fake",
      stageflowVersion: "9.9.9",
      workDirRoot: path.join(storeRoot, "eval-runs"),
    });
    const { evalRunId } = await manager.start({
      projectRoot: fixture.project,
      evalPath: "evals/helper.eval.yaml",
      startedVia: "cli",
    });
    const { run } = await manager.awaitFinished(evalRunId, 10_000);
    expect(run.status).toBe("completed");
    const results = await store.evals.listEvalResults(LOCAL_OWNER, evalRunId);
    expect(results).toHaveLength(1);
    expect(results[0]?.subjectRef).toMatch(/^ses_/);
    await telemetry.emitter.flush();
    expect(telemetry.sink.events).toEqual([{ name: "eval_run_finished", properties: { status: "completed" } }]);
    assertNoPlanted(telemetry.sink, telemetry.emitter);
  });
});
