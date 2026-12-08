import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { stageKeyedAgent } from "../helpers/stageKeyedAgent.js";
import type { FakeAgentBehavior } from "../../src/agent/fakeAgent.js";
import type { StagePort, StageRunInput } from "../../src/agent/port.js";
import { loadPipeline } from "../../src/config/loadPipeline.js";
import { foldRunState, STAGE_ABANDONED_REASON, type EnginePipeline, type GateAnswer } from "../../src/engine/decide.js";
import { answerGate, openGates } from "../../src/engine/gates.js";
import { abandonStage, decideRecovery, resumeStage, retryStage } from "../../src/engine/operatorActions.js";
import { runEngine, type AttemptOutcome, type StageExecutorPort } from "../../src/engine/engineLoop.js";
import type { RunEventStore } from "../../src/engine/eventStore.js";
import type { StoredRunEvent } from "../../src/engine/events.js";
import { LOCAL_OWNER } from "../../src/owner/ownerScope.js";
import { createRunStore } from "../../src/runstore/createStore.js";
import type { RunStore } from "../../src/runstore/port.js";
import { attemptArtifactsDir, attemptSessionPath } from "../../src/runstore/workspaceLayout.js";
import { RunManager } from "../../src/runtime/runManager.js";
import { PipelinePreflightError, runPipeline } from "../../src/runtime/pipelineRunner.js";
import { PipelineValidationError } from "../../src/runtime/pipelineValidationError.js";
import type { StageEnvelope } from "../../src/types/envelope.js";
import { fixedClock, newRunStore } from "../helpers/engineHarness.js";
import { FIXTURES_ROOT, pipelinePath, SAMPLE_TASK } from "../helpers/fixturePaths.js";
import { buildPipelineDagSnapshotFromLoaded } from "../../src/runstore/pipelineDagSnapshot.js";
import type { NormalisedRun, StageFinal } from "./compare.js";
import { promptForGate } from "./gatePrompt.js";
import {
  scriptedAttempt,
  scriptHasHold,
  scriptHasWait,
  type DualEngineScript,
  type ScenarioStep,
  type ScriptedAttempt,
} from "./script.js";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function untilDeadline(label: string, poll: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    if (await poll()) return;
    if (Date.now() > deadline) throw new Error(label);
    await sleep(20);
  }
}

/** Makes each stage attempt's `next()` settle after its scripted `delayMs`. Done here, not in FakeAgentBehavior. */
function withScriptedDelays(
  inner: StagePort,
  script: DualEngineScript,
  holdTarget: { store?: RunStore; runId?: string },
  markerStages: ReadonlySet<string>,
): StagePort {
  const opened = new Map<string, number>();
  const port: StagePort = {
    openStage(input: StageRunInput) {
      const handle = inner.openStage(input);
      const attempt = (opened.get(input.stage.id) ?? 0) + 1;
      opened.set(input.stage.id, attempt);
      const scripted = script[input.stage.id]?.[attempt - 1];
      const delayMs = scripted?.delayMs ?? 0;
      const needsMarker = markerStages.has(input.stage.id);
      if (scripted?.status !== "hold" && delayMs <= 0 && !needsMarker) return handle;
      return {
        stageId: handle.stageId,
        async next() {
          if (delayMs > 0) await sleep(delayMs);
          if (scripted?.status === "hold") {
            await untilDeadline(`hold timed out for ${input.stage.id}`, async () => {
              const detail =
                holdTarget.store !== undefined && holdTarget.runId !== undefined
                  ? await holdTarget.store.readRun(holdTarget.runId)
                  : undefined;
              return detail?.stages.some((row) => row.stage_id === input.stage.id && row.status === "failed") === true;
            });
            return {
              status: "completed" as const,
              result: { ok: false as const, reason: STAGE_ABANDONED_REASON },
            };
          }
          if (needsMarker && scripted?.status !== "verify_failed") {
            const artifacts = attemptArtifactsDir(
              input.roots.runWorkspaceDir,
              input.stage.id,
              input.roots.attempt ?? 1,
            );
            await mkdir(artifacts, { recursive: true });
            await writeFile(path.join(artifacts, "verify-ok"), "ok");
          }
          return handle.next();
        },
        deliverAnswer: (answer) => handle.deliverAnswer(answer),
        close: (options) => handle.close(options),
      };
    },
    async runStage(input) {
      const handle = port.openStage(input);
      const event = await handle.next();
      await handle.close();
      if (event.status === "waiting_for_input") return { ok: false, reason: "unexpected wait" };
      return event.result;
    },
  };
  return port;
}

type WaitingAttempt = Extract<ScriptedAttempt, { status: "waiting" }>;

function waitingSteps(start: ScriptedAttempt): { steps: WaitingAttempt[]; terminal: ScriptedAttempt } {
  const steps: WaitingAttempt[] = [];
  let cursor = start;
  while (cursor.status === "waiting") {
    steps.push(cursor);
    cursor = cursor.then;
  }
  return { steps, terminal: cursor };
}

function behaviorsFor(attempt: ScriptedAttempt): FakeAgentBehavior[] {
  if (attempt.status === "failed" && attempt.onResume !== undefined) {
    return [{ type: "throw", message: attempt.reason }, ...behaviorsFor(attempt.onResume)];
  }
  return [behaviorFor(attempt)];
}

function behaviorFor(attempt: ScriptedAttempt): FakeAgentBehavior {
  if (attempt.status === "succeeded" || attempt.status === "verify_failed") {
    return { type: "emit", envelope: attempt.envelope };
  }
  if (attempt.status === "failed" || attempt.status === "hold") {
    return { type: "throw", message: attempt.status === "hold" ? "held" : attempt.reason };
  }
  const { steps, terminal } = waitingSteps(attempt);
  const waitRequests: unknown[] = [];
  const expectedAnswers: unknown[] = [];
  for (const step of steps) {
    for (let index = 0; index < step.gates.length; index += 1) {
      waitRequests.push(promptForGate(step.gates[index]!));
      expectedAnswers.push(step.answers[index]);
    }
  }
  const envelope =
    terminal.status === "succeeded"
      ? terminal.envelope
      : { status: "failure" as const, summary: terminal.reason, artifacts: [] as string[], payload: {} };
  return { type: "wait_then_emit", waitRequests, expectedAnswers, envelope };
}

function answerQueues(script: DualEngineScript, stageIds: readonly string[]): Map<string, unknown[]> {
  const queues = new Map<string, unknown[]>();
  for (const id of stageIds) {
    const answers: unknown[] = [];
    for (const attempt of script[id] ?? []) {
      for (const step of waitingSteps(attempt).steps) answers.push(...step.answers);
    }
    queues.set(id, answers);
  }
  return queues;
}

function countsOf(kindsByStage: Record<string, string[]>): Record<string, Record<string, number>> {
  const out: Record<string, Record<string, number>> = {};
  for (const id of Object.keys(kindsByStage).sort()) {
    const counts: Record<string, number> = {};
    for (const kind of kindsByStage[id] ?? []) counts[kind] = (counts[kind] ?? 0) + 1;
    if (Object.keys(counts).length > 0) out[id] = counts;
  }
  return out;
}

function sameAnswers(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function pairedAnswers(node: WaitingAttempt): GateAnswer[] {
  return node.gates.map((gate, index) => ({ gateId: gate.gateId, answer: node.answers[index] }));
}

function resumeTarget(start: ScriptedAttempt, answers: GateAnswer[]): ScriptedAttempt {
  const match = waitingSteps(start).steps.find((step) => sameAnswers(pairedAnswers(step), answers));
  return match?.then ?? { status: "failed", reason: "no matching gate answers" };
}

async function settle(node: ScriptedAttempt): Promise<AttemptOutcome> {
  if (node.delayMs !== undefined && node.delayMs > 0) await sleep(node.delayMs);
  if (node.status === "waiting") {
    return {
      status: "waiting",
      gates: node.gates.map((gate) => ({ gateId: gate.gateId, kind: gate.kind, prompt: promptForGate(gate) })),
    };
  }
  if (node.status === "succeeded") return { status: "succeeded", envelope: node.envelope };
  if (node.status === "verify_failed") {
    return {
      status: "verify_failed",
      envelope: node.envelope,
      reason: node.reason,
      ...(node.failedChecks !== undefined ? { failedChecks: node.failedChecks } : {}),
    };
  }
  if (node.status === "hold") return { status: "failed", reason: STAGE_ABANDONED_REASON };
  return {
    status: "failed",
    reason: node.reason,
    ...(node.code !== undefined ? { code: node.code } : {}),
  };
}

async function answerUntilSettled(
  manager: RunManager,
  store: RunStore,
  pipeline: EnginePipeline,
  runId: string,
  script: DualEngineScript,
): Promise<Record<string, string[]>> {
  const order = new Map(pipeline.dag.nodes.map((node, index) => [node.id, index]));
  const queues = answerQueues(
    script,
    pipeline.dag.nodes.map((node) => node.id),
  );
  const seen = new Set<string>();
  const kinds: Record<string, string[]> = {};
  const deadline = Date.now() + 20_000;
  for (;;) {
    const detail = await store.readRun(runId);
    if (detail.status === "succeeded" || detail.status === "failed" || detail.status === "cancelled") return kinds;
    const waiting = detail.stages
      .filter((stage) => stage.status === "waiting_for_input" && stage.pending_prompt !== undefined)
      .sort((a, b) => (order.get(a.stage_id) ?? 0) - (order.get(b.stage_id) ?? 0));
    let delivered = false;
    for (const stage of waiting) {
      const prompt = stage.pending_prompt!;
      const key = `${stage.stage_id}:${prompt.id}`;
      if (seen.has(key)) continue;
      const answer = queues.get(stage.stage_id)?.shift();
      if (answer === undefined) throw new Error(`no scripted answer for ${key}`);
      seen.add(key);
      (kinds[stage.stage_id] ??= []).push(prompt.kind);
      const result = await manager.deliverAnswer(runId, stage.stage_id, answer);
      if (!result.ok) throw new Error(`${key}: ${result.reason}`);
      delivered = true;
    }
    if (!delivered) {
      if (Date.now() > deadline) throw new Error(`timed out answering gates; run status ${detail.status}`);
      await sleep(20);
    }
  }
}

export async function loadFixture(fixture: string): Promise<EnginePipeline> {
  const loaded = await loadPipeline(pipelinePath(fixture), { cwd: FIXTURES_ROOT });
  return { dag: buildPipelineDagSnapshotFromLoaded(loaded) };
}

async function untilTerminal(store: RunStore, runId: string): Promise<void> {
  await untilDeadline(`run ${runId} did not finish`, async () => {
    const meta = await store.readRunMeta(runId);
    return meta.status === "succeeded" || meta.status === "failed" || meta.status === "cancelled";
  });
}

async function untilRunning(store: RunStore, runId: string, stageId: string): Promise<void> {
  await untilDeadline(`${stageId} did not start`, async () => {
    const detail = await store.readRun(runId);
    const stage = detail.stages.find((row) => row.stage_id === stageId);
    if (stage?.status === "running") return true;
    if (detail.status === "succeeded" || detail.status === "failed" || detail.status === "cancelled") {
      throw new Error(`${stageId} never ran; run is ${detail.status}`);
    }
    return false;
  });
}

async function seedResumeSession(store: RunStore, runId: string, stageId: string): Promise<void> {
  const sessionFile = attemptSessionPath(store.getWorkspaceDir(runId), stageId, 1);
  await mkdir(sessionFile.substring(0, sessionFile.lastIndexOf("/")), { recursive: true });
  await writeFile(sessionFile, "{\"role\":\"assistant\",\"text\":\"partial\"}\n");
}

export async function runOnCurrentEngine(
  fixture: string,
  pipeline: EnginePipeline,
  script: DualEngineScript,
  maxActiveStages: number,
  steps: readonly ScenarioStep[] = [],
): Promise<NormalisedRun> {
  const behaviors: Record<string, FakeAgentBehavior[]> = {};
  for (const node of pipeline.dag.nodes) {
    const attempts = script[node.id]?.length ? script[node.id]! : [scriptedAttempt(script, node.id, 1)];
    behaviors[node.id] = attempts.flatMap(behaviorsFor);
  }
  const holdTarget: { store?: RunStore; runId?: string } = {};
  const markerStages = new Set(
    pipeline.dag.nodes
      .filter((node) =>
        node.completion?.checks.some((check) => check.type === "artifact" && check.path === "verify-ok"),
      )
      .map((node) => node.id),
  );
  const agent = withScriptedDelays(stageKeyedAgent(behaviors), script, holdTarget, markerStages);
  const root = await mkdtemp(path.join(tmpdir(), "sf-dual-"));
  try {
    const store = createRunStore({ rootDir: root });
    holdTarget.store = store;
    let runId: string;
    let gates: Record<string, Record<string, number>> = {};
    if (scriptHasWait(script) || scriptHasHold(script) || steps.length > 0) {
      const manager = new RunManager({
        agent,
        store,
        cwd: FIXTURES_ROOT,
        executionMode: "inprocess",
        maxActiveStagesPerRun: maxActiveStages,
      });
      const started = await manager.startRun({
        owner: LOCAL_OWNER,
        pipeline: pipelinePath(fixture),
        task: SAMPLE_TASK,
      });
      if (!started.ok) throw new Error(started.reason);
      runId = started.runId;
      holdTarget.runId = started.runId;
      try {
        const answering = scriptHasWait(script)
          ? answerUntilSettled(manager, store, pipeline, started.runId, script)
          : Promise.resolve({} as Record<string, string[]>);
        const abandoning = (async () => {
          for (const step of steps) {
            if (step.op !== "abandon") continue;
            await untilRunning(store, runId, step.stageId);
            const result = await manager.abandonStage(runId, step.stageId);
            if (!result.ok) throw new Error(result.reason);
          }
        })();
        const [kinds] = await Promise.all([answering, abandoning, started.done]);
        gates = countsOf(kinds);
        for (const step of steps) {
          if (step.op === "abandon") continue;
          if (step.op === "retry") {
            const result = await manager.retryStage(runId, step.stageId);
            if (!result.ok) throw new Error(result.reason);
          } else if (step.op === "resume") {
            await seedResumeSession(store, runId, step.stageId);
            const result = await manager.resumeTimedOutStage(runId, step.stageId);
            if (!result.ok) throw new Error(result.reason);
          } else {
            const result =
              step.action === "stop"
                ? await manager.stopManualRecovery(runId, step.stageId)
                : await manager.recoverManualStage(runId, step.stageId, step.guidance);
            if (!result.ok) throw new Error(result.reason);
          }
          await untilTerminal(store, runId);
        }
      } catch (error) {
        await manager.cancelRun(started.runId, "harness").catch(() => undefined);
        await started.done.catch(() => undefined);
        throw error;
      }
    } else {
      const result = await runPipeline({
        owner: LOCAL_OWNER,
        agent,
        store,
        taskPath: SAMPLE_TASK,
        pipeline: pipelinePath(fixture),
        cwd: FIXTURES_ROOT,
        maxActiveStagesPerRun: maxActiveStages,
        executionMode: "inprocess",
      });
      runId = result.runId;
    }
    const detail = await store.readRun(runId);
    const stages: NormalisedRun["stages"] = {};
    const times = new Map<string, { started?: string; finished?: string }>();
    for (const node of pipeline.dag.nodes) {
      const snapshot = detail.stages.find((s) => s.stage_id === node.id);
      const executions = await store.listStageExecutions(runId, node.id);
      const final: StageFinal =
        snapshot?.status === "succeeded" || snapshot?.status === "failed" || snapshot?.status === "skipped"
          ? snapshot.status
          : "not_started";
      const last = executions[executions.length - 1];
      stages[node.id] = {
        final,
        attempts: executions.length,
        ...(final === "succeeded" && snapshot?.envelope ? { envelope: snapshot.envelope } : {}),
      };
      if (last !== undefined) times.set(node.id, { started: executions[0]?.started_at, finished: last.finished_at });
    }
    const happensBefore: Array<[string, string]> = [];
    for (const node of pipeline.dag.nodes) {
      for (const edge of node.needsEdges) {
        const a = times.get(edge.id);
        const b = times.get(node.id);
        if (a?.finished === undefined || b?.started === undefined) continue;
        if (Date.parse(a.finished) <= Date.parse(b.started)) happensBefore.push([edge.id, node.id]);
      }
    }
    const status = detail.status === "succeeded" || detail.status === "cancelled" ? detail.status : "failed";
    return { status, stages, happensBefore, gates };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function until(predicate: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error("timed out waiting for gate answers");
    await sleep(5);
  }
}

function byStageIndex(pipeline: EnginePipeline, left: string, right: string): number {
  const order = new Map(pipeline.dag.nodes.map((node, index) => [node.id, index]));
  return (order.get(left) ?? 0) - (order.get(right) ?? 0);
}

/** Answers each open gate while the engine is still running, in stage order, then open order. */
function answerAsGatesOpen(input: {
  store: RunEventStore;
  runId: string;
  pipeline: EnginePipeline;
  queues: Map<string, unknown[]>;
  clock: () => string;
  stopped: () => boolean;
}): Promise<void> {
  const seen = new Set<string>();
  return (async () => {
    while (!input.stopped()) {
      const open = openGates(await input.store.read(LOCAL_OWNER, input.runId))
        .filter((gate) => !seen.has(`${gate.stageInstanceId}:${gate.gateId}`))
        .sort((left, right) => byStageIndex(input.pipeline, left.stageInstanceId, right.stageInstanceId));
      if (open.length === 0) {
        await sleep(5);
        continue;
      }
      for (const gate of open) {
        if (input.stopped()) return;
        const key = `${gate.stageInstanceId}:${gate.gateId}`;
        seen.add(key);
        const answer = input.queues.get(gate.stageInstanceId)?.shift();
        if (answer === undefined) throw new Error(`no scripted answer for ${key}`);
        await answerGate({
          store: input.store,
          owner: LOCAL_OWNER,
          runId: input.runId,
          gateId: gate.gateId,
          answer,
          at: input.clock(),
        });
      }
    }
  })();
}

export async function newEngineLog(
  pipeline: EnginePipeline,
  script: DualEngineScript,
  maxActiveStages: number,
  steps: readonly ScenarioStep[] = [],
): Promise<{ status: "succeeded" | "failed" | "cancelled"; events: StoredRunEvent[] }> {
  const queues = answerQueues(
    script,
    pipeline.dag.nodes.map((node) => node.id),
  );
  const { store, runId } = newRunStore();
  const executor: StageExecutorPort = {
    async runAttempt({ stageInstanceId, attempt, signal }) {
      const node = scriptedAttempt(script, stageInstanceId, attempt);
      if (node.status === "hold") {
        await untilDeadline(`hold timed out for ${stageInstanceId}`, async () => {
          if (signal.aborted) return true;
          const seen = await store.read(LOCAL_OWNER, runId);
          return seen.some(
            (entry) => entry.event.type === "StageAbandoned" && entry.event.stageInstanceId === stageInstanceId,
          );
        });
        if (signal.aborted) return { status: "failed", reason: "aborted", code: "CANCELLED" };
        return { status: "failed", reason: STAGE_ABANDONED_REASON };
      }
      return settle(node);
    },
    async resumeAttempt({ stageInstanceId, attempt, mode, answers }) {
      const node = scriptedAttempt(script, stageInstanceId, attempt);
      if (mode === "continue" && node.status === "failed" && node.onResume !== undefined) return settle(node.onResume);
      return settle(resumeTarget(node, answers));
    },
  };
  const clock = fixedClock();
  let stop = false;
  let answerFailure: unknown;
  const answering = answerAsGatesOpen({
    store,
    runId,
    pipeline,
    queues,
    clock,
    stopped: () => stop,
  }).catch((error: unknown) => {
    answerFailure = error;
  });
  try {
    const engineInput = {
      owner: LOCAL_OWNER,
      runId,
      pipeline,
      pipelineId: "fixture",
      revision: null,
      store: store as RunEventStore,
      executor,
      clock,
      maxActiveStages,
      signal: new AbortController().signal,
    };
    const drive = async () => {
      let outcome = await runEngine(engineInput);
      while (outcome.status === "waiting") {
        if (answerFailure !== undefined) throw answerFailure;
        await until(async () => answerFailure !== undefined || openGates(await store.read(LOCAL_OWNER, runId)).length === 0);
        if (answerFailure !== undefined) throw answerFailure;
        outcome = await runEngine(engineInput);
      }
      return outcome;
    };
    const abandoning = (async () => {
      for (const step of steps) {
        if (step.op !== "abandon") continue;
        await until(async () => {
          const seen = await store.read(LOCAL_OWNER, runId);
          return seen.some(
            (entry) => entry.event.type === "AttemptStarted" && entry.event.stageInstanceId === step.stageId,
          );
        });
        await abandonStage({
          store,
          owner: LOCAL_OWNER,
          runId,
          stageInstanceId: step.stageId,
          at: clock(),
        });
      }
    })();
    let outcome = (await Promise.all([drive(), abandoning]))[0];
    if (answerFailure !== undefined) throw answerFailure;
    for (const step of steps) {
      if (step.op === "abandon") continue;
      const at = clock();
      const action = {
        store,
        owner: LOCAL_OWNER,
        runId,
        stageInstanceId: step.stageId,
        at,
      };
      if (step.op === "retry") await retryStage(action);
      else if (step.op === "resume") await resumeStage(action);
      else {
        await decideRecovery({
          ...action,
          action: step.action,
          ...(step.guidance !== undefined ? { guidance: step.guidance } : {}),
        });
      }
      outcome = await drive();
      if (answerFailure !== undefined) throw answerFailure;
    }
    if (outcome.status !== "succeeded" && outcome.status !== "failed" && outcome.status !== "cancelled") {
      throw new Error(`run parked: ${outcome.status}`);
    }
    return { status: outcome.status, events: await store.read(LOCAL_OWNER, runId) };
  } finally {
    stop = true;
    await answering;
  }
}

export async function runOnNewEngine(
  pipeline: EnginePipeline,
  script: DualEngineScript,
  maxActiveStages: number,
  steps: readonly ScenarioStep[] = [],
): Promise<NormalisedRun & { events: StoredRunEvent[] }> {
  const { status, events } = await newEngineLog(pipeline, script, maxActiveStages, steps);
  const folded = foldRunState(events);
  const stages: NormalisedRun["stages"] = {};
  for (const node of pipeline.dag.nodes) {
    const inst = folded.instances.get(node.id);
    const final: StageFinal =
      inst?.state === "succeeded" || inst?.state === "failed" || inst?.state === "skipped"
        ? inst.state
        : "not_started";
    stages[node.id] = {
      final,
      attempts: inst?.attempt ?? 0,
      ...(final === "succeeded" && inst?.envelope ? { envelope: inst.envelope as StageEnvelope } : {}),
    };
  }
  const finishedAt = new Map<string, number>();
  const scheduledAt = new Map<string, number>();
  const kinds: Record<string, string[]> = {};
  events.forEach(({ event }, index) => {
    if (event.type === "AttemptSucceeded" || event.type === "AttemptFailed" || event.type === "VerifyFailed") {
      finishedAt.set(event.stageInstanceId, index);
    }
    if (event.type === "StageScheduled" && !scheduledAt.has(event.stageInstanceId)) {
      scheduledAt.set(event.stageInstanceId, index);
    }
    if (event.type === "GateOpened") (kinds[event.stageInstanceId] ??= []).push(event.kind);
  });
  const happensBefore: Array<[string, string]> = [];
  for (const node of pipeline.dag.nodes) {
    for (const edge of node.needsEdges) {
      const a = finishedAt.get(edge.id);
      const b = scheduledAt.get(node.id);
      if (a !== undefined && b !== undefined && a < b) happensBefore.push([edge.id, node.id]);
    }
  }
  return { status, stages, happensBefore, gates: countsOf(kinds), events };
}

/** The current engine refused to start the run (validation or preflight with the sample task); not a disagreement. */
export function isPreRunRejection(error: unknown): boolean {
  return error instanceof PipelineValidationError || error instanceof PipelinePreflightError;
}
