import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { stageKeyedAgent } from "../helpers/stageKeyedAgent.js";
import type { FakeAgentBehavior } from "../../src/agent/fakeAgent.js";
import type { StagePort, StageRunInput } from "../../src/agent/port.js";
import { loadPipeline } from "../../src/config/loadPipeline.js";
import { foldRunState, type EnginePipeline } from "../../src/engine/decide.js";
import { runEngine, type StageExecutorPort } from "../../src/engine/engineLoop.js";
import type { RunEventStore } from "../../src/engine/eventStore.js";
import { LOCAL_OWNER } from "../../src/owner/ownerScope.js";
import { createRunStore } from "../../src/runstore/createStore.js";
import { PipelinePreflightError, runPipeline } from "../../src/runtime/pipelineRunner.js";
import { PipelineValidationError } from "../../src/runtime/pipelineValidationError.js";
import type { StageEnvelope } from "../../src/types/envelope.js";
import { fixedClock, newRunStore } from "../helpers/engineHarness.js";
import { FIXTURES_ROOT, pipelinePath, SAMPLE_TASK } from "../helpers/fixturePaths.js";
import { buildPipelineDagSnapshotFromLoaded } from "../../src/runstore/pipelineDagSnapshot.js";
import type { NormalisedRun, StageFinal } from "./compare.js";
import { scriptedAttempt, type DualEngineScript } from "./script.js";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Makes each stage attempt's `next()` settle after its scripted `delayMs`. Done here, not in FakeAgentBehavior. */
function withScriptedDelays(inner: StagePort, script: DualEngineScript): StagePort {
  const opened = new Map<string, number>();
  const port: StagePort = {
    openStage(input: StageRunInput) {
      const handle = inner.openStage(input);
      const attempt = (opened.get(input.stage.id) ?? 0) + 1;
      opened.set(input.stage.id, attempt);
      const delayMs = script[input.stage.id]?.[attempt - 1]?.delayMs ?? 0;
      if (delayMs <= 0) return handle;
      return {
        stageId: handle.stageId,
        async next() {
          await sleep(delayMs);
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

export async function loadFixture(fixture: string): Promise<EnginePipeline> {
  const loaded = await loadPipeline(pipelinePath(fixture), { cwd: FIXTURES_ROOT });
  return { dag: buildPipelineDagSnapshotFromLoaded(loaded) };
}

export async function runOnCurrentEngine(
  fixture: string,
  pipeline: EnginePipeline,
  script: DualEngineScript,
  maxActiveStages: number,
): Promise<NormalisedRun> {
  const behaviors: Record<string, FakeAgentBehavior[]> = {};
  for (const node of pipeline.dag.nodes) {
    const attempts = script[node.id]?.length ? script[node.id]! : [scriptedAttempt(script, node.id, 1)];
    behaviors[node.id] = attempts.map((a) =>
      a.status === "succeeded"
        ? { type: "emit", envelope: a.envelope }
        : { type: "throw", message: a.reason },
    );
  }
  const agent = withScriptedDelays(stageKeyedAgent(behaviors), script);
  const root = await mkdtemp(path.join(tmpdir(), "sf-dual-"));
  try {
    const store = createRunStore({ rootDir: root });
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
    const detail = await store.readRun(result.runId);
    const stages: NormalisedRun["stages"] = {};
    const times = new Map<string, { started?: string; finished?: string }>();
    for (const node of pipeline.dag.nodes) {
      const snapshot = detail.stages.find((s) => s.stage_id === node.id);
      const executions = await store.listStageExecutions(result.runId, node.id);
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
    return { status, stages, happensBefore };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

export async function runOnNewEngine(
  pipeline: EnginePipeline,
  script: DualEngineScript,
  maxActiveStages: number,
): Promise<NormalisedRun> {
  const executor: StageExecutorPort = {
    async runAttempt({ stageInstanceId, attempt }) {
      const scripted = scriptedAttempt(script, stageInstanceId, attempt);
      if (scripted.delayMs !== undefined && scripted.delayMs > 0) await sleep(scripted.delayMs);
      return scripted.status === "succeeded"
        ? { status: "succeeded", envelope: scripted.envelope }
        : { status: "failed", reason: scripted.reason };
    },
  };
  const { store, runId } = newRunStore();
  const { status } = await runEngine({
    owner: LOCAL_OWNER,
    runId,
    pipeline,
    pipelineId: "fixture",
    revision: null,
    store: store as RunEventStore,
    executor,
    clock: fixedClock(),
    maxActiveStages,
    signal: new AbortController().signal,
  });
  const events = await store.read(LOCAL_OWNER, runId);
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
  events.forEach(({ event }, index) => {
    if (event.type === "AttemptSucceeded" || event.type === "AttemptFailed") {
      finishedAt.set(event.stageInstanceId, index);
    }
    if (event.type === "StageScheduled" && !scheduledAt.has(event.stageInstanceId)) {
      scheduledAt.set(event.stageInstanceId, index);
    }
  });
  const happensBefore: Array<[string, string]> = [];
  for (const node of pipeline.dag.nodes) {
    for (const edge of node.needsEdges) {
      const a = finishedAt.get(edge.id);
      const b = scheduledAt.get(node.id);
      if (a !== undefined && b !== undefined && a < b) happensBefore.push([edge.id, node.id]);
    }
  }
  return { status, stages, happensBefore };
}

/** The current engine refused to start the run (validation or preflight with the sample task); not a disagreement. */
export function isPreRunRejection(error: unknown): boolean {
  return error instanceof PipelineValidationError || error instanceof PipelinePreflightError;
}
