import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { BrowserRunner, StageBrowserSupport } from "../../src/browser/browserHost.js";
import { createLocalBrowserHost } from "../../src/browser/localBrowserHost.js";
import { createLocalProfileStore } from "../../src/browser/localProfileStore.js";
import { createInMemoryProfileLock } from "../../src/browser/memoryProfileLock.js";
import { resetGlobalStageflowHomeForTests } from "../../src/project/globalHome.js";
import { stageKeyedAgent } from "../helpers/stageKeyedAgent.js";
import type { FakeAgentBehavior } from "../../src/agent/fakeAgent.js";
import type { StagePort, StageRunInput } from "../../src/agent/port.js";
import { loadPipeline } from "../../src/config/loadPipeline.js";
import { loadTaskFromYaml } from "../../src/config/loadTask.js";
import { effectiveDag, foldRunState, STAGE_ABANDONED_REASON, type EnginePipeline, type GateAnswer } from "../../src/engine/decide.js";
import { expandJoinParent } from "../../src/config/joinReadiness.js";
import { instancesOfDefinition } from "../../src/runstore/pipelineDagSnapshot.js";
import { answerGate, openGates } from "../../src/engine/gates.js";
import { abandonStage, decideFeedbackLoop, decideRecovery, resumeStage, retryStage } from "../../src/engine/operatorActions.js";
import {
  NEXT_ENGINE_PROCESS_DROP,
  runEngine,
  type AttemptOutcome,
  type RouteFunctionPort,
  type StageExecutorPort,
} from "../../src/engine/engineLoop.js";
import type { RunEventStore } from "../../src/engine/eventStore.js";
import type { StoredRunEvent } from "../../src/engine/events.js";
import { LOCAL_OWNER } from "../../src/owner/ownerScope.js";
import { createRunStore } from "../../src/runstore/createStore.js";
import type { RunStore } from "../../src/runstore/port.js";
import { attemptArtifactsDir, attemptSessionPath } from "../../src/runstore/workspaceLayout.js";
import { RunManager } from "../../src/runtime/runManager.js";
import {
  beginEngineShadow,
  engineShadowDone,
  engineShadowEnabled,
  observeRunStore,
  type ShadowReport,
} from "../../src/runtime/engineShadow.js";
import { PipelinePreflightError, executeStages, runPipeline } from "../../src/runtime/pipelineRunner.js";
import { runPipelineDag } from "../../src/runtime/pipelineScheduler.js";
import { judgeFunctionRoute, type FunctionRouteInvoker } from "../../src/runtime/functionRoute.js";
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
  type ScriptedRoute,
  type ScriptedRoutes,
} from "./script.js";

/** Attempts the current engine's fake agent is given per stage; a scenario that runs a stage more often needs a larger ceiling. */
const SCRIPTED_ATTEMPT_CEILING = 8;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function untilDeadline(label: string, poll: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    if (await poll()) return;
    if (Date.now() > deadline) throw new Error(label);
    await sleep(20);
  }
}

/** Stages whose `interrupted` attempt reached its model turn, where a `restart` step stops the Host. */
class Stalls {
  private readonly reached = new Set<string>();

  mark(stageId: string): void {
    this.reached.add(stageId);
  }

  has(stageId: string): boolean {
    return this.reached.has(stageId);
  }

  until(stageId: string): Promise<void> {
    return untilDeadline(`${stageId} never reached its interrupted model turn`, async () => this.reached.has(stageId));
  }
}

/** The Host's process is gone, so the stalled model turn never answers. */
const neverSettles = <T>(): Promise<T> => new Promise<T>(() => undefined);

/** Makes each stage attempt's `next()` settle after its scripted `delayMs`. Done here, not in FakeAgentBehavior. */
function withScriptedDelays(
  inner: StagePort,
  script: DualEngineScript,
  holdTarget: { store?: RunStore; runId?: string },
  markerStages: ReadonlySet<string>,
  stalls: Stalls,
): StagePort {
  const opened = new Map<string, number>();
  const relaunched = new Set<string>();
  const port: StagePort = {
    openStage(input: StageRunInput) {
      const handle = inner.openStage(input);
      const instanceId = input.stageId ?? input.stage.id;
      // A new Host picking up the stalled attempt opens it again; the fake agent's next behavior is its `then`.
      if (stalls.has(instanceId) && !relaunched.has(instanceId)) {
        relaunched.add(instanceId);
        return handle;
      }
      const attempt = (opened.get(instanceId) ?? 0) + 1;
      opened.set(instanceId, attempt);
      const scripted = script[instanceId]?.[attempt - 1];
      if (scripted?.status === "interrupted") {
        return {
          stageId: handle.stageId,
          next() {
            stalls.mark(instanceId);
            return neverSettles();
          },
          deliverAnswer: (answer) => handle.deliverAnswer(answer),
          close: (options) => handle.close(options),
        };
      }
      const delayMs = scripted?.delayMs ?? 0;
      const needsMarker = markerStages.has(input.stage.id);
      if (scripted?.status !== "hold" && delayMs <= 0 && !needsMarker) return handle;
      return {
        stageId: handle.stageId,
        async next() {
          if (delayMs > 0) await sleep(delayMs);
          if (scripted?.status === "hold") {
            await untilDeadline(`hold timed out for ${instanceId}`, async () => {
              const detail =
                holdTarget.store !== undefined && holdTarget.runId !== undefined
                  ? await holdTarget.store.readRun(LOCAL_OWNER, holdTarget.runId)
                  : undefined;
              return detail?.stages.some((row) => row.stage_id === instanceId && row.status === "failed") === true;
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
  if (attempt.status === "interrupted") {
    // The first open stalls before the fake agent runs; a relaunch after the restart takes `then`.
    return [{ type: "throw", message: "interrupted" }, ...behaviorsFor(attempt.then)];
  }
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
  if (attempt.status === "interrupted") return behaviorFor(attempt.then);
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
    terminal.status === "succeeded" || terminal.status === "verify_failed"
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

const FEEDBACK_SESSION_MODES = new Set(["feedback_resume", "new_session"]);

/**
 * Keeps only stages that had a feedback session mode, with `none` for an attempt that had none.
 * Other modes (a resume after answers or a timeout) are not feedback loops and are not compared.
 */
function sessionModesOf(byStage: Record<string, Array<string | undefined>>): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const id of Object.keys(byStage).sort()) {
    const modes = (byStage[id] ?? []).map((mode) => (mode !== undefined && FEEDBACK_SESSION_MODES.has(mode) ? mode : "none"));
    if (modes.every((mode) => mode === "none")) continue;
    out[id] = modes;
  }
  return out;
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
  if (node.status === "interrupted") return settle(node.then);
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
    // Only the durable status ends the loop: a stage row that just failed, with its repair attempt not yet recorded,
    // makes the derived one read `failed` while the run goes on to ask for more answers.
    const meta = await store.readRunMeta(LOCAL_OWNER, runId);
    if (meta.status === "succeeded" || meta.status === "failed" || meta.status === "cancelled") return kinds;
    const detail = await store.readRun(LOCAL_OWNER, runId);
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

/** Every DAG edge a → b, a Join's edges read through its clone instances, plus each sequential instance after the one before it. */
function orderingPairs(dag: EnginePipeline["dag"]): Array<[string, string]> {
  const pairs: Array<[string, string]> = [];
  for (const node of dag.nodes) {
    for (const edge of node.needsEdges) {
      for (const parent of expandJoinParent(dag, edge.id)) pairs.push([parent, node.id]);
    }
    const emitter = typeof node.needs === "string" ? dag.nodes.find((n) => n.id === node.needs) : undefined;
    if (emitter?.clone_mode === "sequential" && node.definition_id !== undefined && node.definition_id !== node.id) {
      const siblings = instancesOfDefinition(dag, node.definition_id);
      const index = siblings.indexOf(node.id);
      if (index > 0) pairs.push([siblings[index - 1]!, node.id]);
    }
  }
  return pairs;
}

export async function loadFixture(fixture: string): Promise<EnginePipeline> {
  const loaded = await loadPipeline(pipelinePath(fixture), { cwd: FIXTURES_ROOT });
  return { dag: buildPipelineDagSnapshotFromLoaded(loaded) };
}

async function untilTerminal(store: RunStore, runId: string): Promise<void> {
  await untilDeadline(`run ${runId} did not finish`, async () => {
    const meta = await store.readRunMeta(LOCAL_OWNER, runId);
    return meta.status === "succeeded" || meta.status === "failed" || meta.status === "cancelled";
  });
}

function stageStamp(detail: { stages: Array<{ stage_id: string; status: string; attempt_count?: number }> }): string {
  return detail.stages.map((stage) => `${stage.stage_id}:${stage.status}:${stage.attempt_count ?? 0}`).join(",");
}

async function untilLeftFailed(store: RunStore, runId: string): Promise<void> {
  const initial = (await store.readRunMeta(LOCAL_OWNER, runId)).status;
  let left = initial === "running" || initial === "queued";
  await untilDeadline(`run ${runId} did not finish after the operator action`, async () => {
    const status = (await store.readRunMeta(LOCAL_OWNER, runId)).status;
    if (status === "running" || status === "queued") left = true;
    if (status === "succeeded" || status === "cancelled") return true;
    return status === "failed" && (left || status !== initial);
  });
}

async function untilDecisionSettled(store: RunStore, runId: string, before: string, terminal: boolean): Promise<void> {
  await untilDeadline(`feedback decision did not settle ${runId}`, async () => {
    const detail = await store.readRun(LOCAL_OWNER, runId);
    if (detail.stages.some((stage) => stage.status === "running")) return false;
    if (detail.status === "succeeded" || detail.status === "failed" || detail.status === "cancelled") return true;
    if (terminal) return false;
    const parked = detail.waiting_kind === "feedback_loop_decision" || detail.stages.some((stage) => stage.status === "waiting_for_input");
    return parked && stageStamp(detail) !== before;
  });
}

async function untilRunning(store: RunStore, runId: string, stageId: string): Promise<void> {
  await untilDeadline(`${stageId} did not start`, async () => {
    const detail = await store.readRun(LOCAL_OWNER, runId);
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

/** The first call of a stage takes the first entry. A stage with none selects every eligible child. */
function nextRoute(routes: ScriptedRoutes | undefined, calls: Map<string, number>, stageId: string): ScriptedRoute | undefined {
  const index = calls.get(stageId) ?? 0;
  calls.set(stageId, index + 1);
  return routes?.[stageId]?.[index];
}

function currentRouteInvoker(routes: ScriptedRoutes | undefined): FunctionRouteInvoker {
  const calls = new Map<string, number>();
  return {
    async invoke(call) {
      const entry = nextRoute(routes, calls, call.stageId);
      if (entry === undefined) return { ok: true, value: { nextStageIds: call.children.map((child) => child.id) } };
      if (entry.status === "selected") return { ok: true, value: { nextStageIds: entry.nextStageIds } };
      if (entry.status === "answer") return { ok: true, value: entry.value };
      return {
        ok: false,
        ...(entry.code !== undefined ? { code: entry.code } : {}),
        ...(entry.message !== undefined ? { message: entry.message } : {}),
      };
    },
  };
}

function newRoutePort(routes: ScriptedRoutes | undefined): RouteFunctionPort & { calls: string[] } {
  const counts = new Map<string, number>();
  const port: RouteFunctionPort & { calls: string[] } = {
    calls: [],
    async select({ stageInstanceId, children }) {
      port.calls.push(stageInstanceId);
      const entry = nextRoute(routes, counts, stageInstanceId);
      const eligible = children.map((child) => child.id);
      if (entry === undefined) return { status: "selected", nextStageIds: eligible };
      if (entry.status === "selected") return { status: "selected", nextStageIds: entry.nextStageIds };
      if (entry.status === "error") {
        return {
          status: "error",
          ...(entry.code !== undefined ? { code: entry.code } : {}),
          ...(entry.message !== undefined ? { message: entry.message } : {}),
        };
      }
      const judged = judgeFunctionRoute(entry.value, new Set(eligible));
      return judged.status === "selected"
        ? { status: "selected", nextStageIds: judged.nextStageIds }
        : {
            status: "error",
            ...(judged.code !== undefined ? { code: judged.code } : {}),
            ...(judged.message !== undefined ? { message: judged.message } : {}),
          };
    },
  };
  return port;
}

/** The two halts have their own text; any other run reason is an ordinary stage failure. */
function haltReasonOf(reason: string | undefined): string | undefined {
  if (reason === undefined) return undefined;
  return /route if field missing from payload$|^routing failed for stage /.test(reason) ? reason : undefined;
}

const TOOLCHAIN_ENV_KEYS = ["STAGEFLOW_HOME", "STAGEFLOW_TOOLCHAIN_MANIFEST"] as const;

/** A scripted browser: no real `agent-browser`, a per-run socket root, and `get url` answered from `urls`. */
async function withFakeBrowser<T>(
  urls: readonly string[],
  run: (browser: StageBrowserSupport) => Promise<T>,
): Promise<T> {
  const root = await mkdtemp(path.join(tmpdir(), "sf-db-"));
  const saved = TOOLCHAIN_ENV_KEYS.map((key) => [key, process.env[key]] as const);
  try {
    const manifest = path.join(root, "toolchain.json");
    await writeFile(manifest, JSON.stringify({ tools: { "agent-browser": { path: "/bin/true", version: "0.38.2" } } }));
    process.env.STAGEFLOW_HOME = path.join(root, "home");
    process.env.STAGEFLOW_TOOLCHAIN_MANIFEST = manifest;
    resetGlobalStageflowHomeForTests();
    let urlIndex = 0;
    const runner: BrowserRunner = async (args) => {
      if (args[0] === "get" && args[1] === "cdp-url") return { code: 0, stdout: "ws://127.0.0.1:41000/devtools/browser/anchor\n" };
      if (args[0] === "open" && args[1] !== "about:blank") urlIndex += 1;
      if (args[0] === "get" && args[1] === "url") {
        return { code: 0, stdout: `${urls[Math.min(Math.max(urlIndex - 1, 0), urls.length - 1)]}\n` };
      }
      return { code: 0 };
    };
    const socketRoot = path.join(root, "sock");
    return await run({
      host: createLocalBrowserHost({ platform: "darwin", hostEnv: {}, socketRoot }),
      profiles: createLocalProfileStore(),
      runner,
      locks: createInMemoryProfileLock(),
      closeWaitMs: 100,
      socketRoot,
      loginCheck: { settleMs: 0 },
      display: () => ({ hasDisplay: true, docker: false }),
    });
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    resetGlobalStageflowHomeForTests();
    // Browser teardown can still be writing session and lock files when the run reports done; retry on ENOTEMPTY.
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

export async function runOnCurrentEngine(
  fixture: string,
  pipeline: EnginePipeline,
  script: DualEngineScript,
  maxActiveStages: number,
  steps: readonly ScenarioStep[] = [],
  extras: { routes?: ScriptedRoutes; dropOutputSchemas?: boolean; browserUrls?: string[] } = {},
): Promise<NormalisedRun & { shadow?: ShadowReport }> {
  return runEngineSide(fixture, pipeline, script, maxActiveStages, steps, extras, false);
}

/** The same fixture through `RunManager` with `SF_ENGINE=next` and the real stage executor. */
export async function runOnNextEngine(
  fixture: string,
  pipeline: EnginePipeline,
  script: DualEngineScript,
  maxActiveStages: number,
  steps: readonly ScenarioStep[] = [],
  extras: { routes?: ScriptedRoutes; dropOutputSchemas?: boolean; browserUrls?: string[] } = {},
): Promise<NormalisedRun> {
  return runEngineSide(fixture, pipeline, script, maxActiveStages, steps, extras, true);
}

async function runEngineSide(
  fixture: string,
  pipeline: EnginePipeline,
  script: DualEngineScript,
  maxActiveStages: number,
  steps: readonly ScenarioStep[],
  extras: { routes?: ScriptedRoutes; dropOutputSchemas?: boolean; browserUrls?: string[] },
  nextEngine: boolean,
): Promise<NormalisedRun & { shadow?: ShadowReport }> {
  if (extras.browserUrls === undefined) {
    return runOnCurrentEngineWith(fixture, pipeline, script, maxActiveStages, steps, extras, undefined, nextEngine);
  }
  return withFakeBrowser(extras.browserUrls, (browser) =>
    runOnCurrentEngineWith(fixture, pipeline, script, maxActiveStages, steps, extras, browser, nextEngine),
  );
}

async function runOnCurrentEngineWith(
  fixture: string,
  pipeline: EnginePipeline,
  script: DualEngineScript,
  maxActiveStages: number,
  steps: readonly ScenarioStep[] = [],
  extras: { routes?: ScriptedRoutes; dropOutputSchemas?: boolean },
  browser: StageBrowserSupport | undefined,
  nextEngine = false,
): Promise<NormalisedRun & { shadow?: ShadowReport }> {
  const { routes } = extras;
  const routed = pipeline.dag.nodes.some((node) => node.routeFunction !== undefined);
  const prepared = routed || extras.dropOutputSchemas === true;
  if (routed && (scriptHasWait(script) || scriptHasHold(script) || steps.length > 0)) {
    throw new Error("a function route cannot be combined with waits, holds or steps in the harness");
  }
  const behaviors: Record<string, FakeAgentBehavior[]> = {};
  // Clone instances are minted while the run goes, so the script names them; the catalog child never runs.
  for (const id of new Set([...pipeline.dag.nodes.map((node) => node.id), ...Object.keys(script)])) {
    // The new engine answers an attempt past the script with the default success; the fake agent has to be told so.
    const scripted = script[id] ?? [];
    const attempts = [
      ...scripted,
      ...Array.from({ length: Math.max(0, SCRIPTED_ATTEMPT_CEILING - scripted.length) }, (_, i) =>
        scriptedAttempt(script, id, scripted.length + i + 1),
      ),
    ];
    behaviors[id] = attempts.flatMap(behaviorsFor);
  }
  const holdTarget: { store?: RunStore; runId?: string } = {};
  const markerStages = new Set(
    pipeline.dag.nodes
      .filter((node) =>
        node.completion?.checks.some((check) => check.type === "artifact" && check.path === "verify-ok"),
      )
      .map((node) => node.id),
  );
  const keyed = stageKeyedAgent(behaviors, { stageKey: (input) => input.stageId ?? input.stage.id });
  const stalls = new Stalls();
  const agent = withScriptedDelays(keyed, script, holdTarget, markerStages, stalls);
  const root = await mkdtemp(path.join(tmpdir(), "sf-dual-"));
  try {
    const createdStore = createRunStore({ rootDir: root });
    const store = engineShadowEnabled() ? observeRunStore(createdStore) : createdStore;
    holdTarget.store = store;
    let runId: string;
    let reason: string | undefined;
    let gates: Record<string, Record<string, number>> = {};
    if (prepared) {
      const taskYaml = await readFile(SAMPLE_TASK, "utf8");
      const task = loadTaskFromYaml(taskYaml, SAMPLE_TASK);
      const loaded = await loadPipeline(pipelinePath(fixture), { cwd: FIXTURES_ROOT, projectRoot: FIXTURES_ROOT });
      if (extras.dropOutputSchemas === true) {
        for (const stage of loaded.stages) delete stage.payload_schema;
      }
      const created = await store.createRun({
        owner: LOCAL_OWNER,
        pipelineId: loaded.pipeline.id,
        taskYaml,
        taskId: task.id,
        pipelineDag: buildPipelineDagSnapshotFromLoaded(loaded),
        catalogRevision: null,
        ...(nextEngine ? { engine: "next" as const } : {}),
      });
      const shadow = engineShadowEnabled()
        ? beginEngineShadow({
            owner: LOCAL_OWNER,
            store,
            runId: created.runId,
            workspaceDir: created.workspaceDir,
            maxActiveStages,
          })
        : undefined;
      const preparedRun = {
        task,
        loaded,
        run: { owner: LOCAL_OWNER, runId: created.runId, workspaceDir: created.workspaceDir },
        agent,
        store,
        cwd: FIXTURES_ROOT,
        projectRoot: FIXTURES_ROOT,
      };
      const result = nextEngine
        ? await executeStages(preparedRun, {
            maxActiveStagesPerRun: maxActiveStages,
            executionMode: "inprocess",
            functionRouteInvoker: currentRouteInvoker(routes),
          })
        : await runPipelineDag({
            prepared: preparedRun,
            maxActiveStagesPerRun: maxActiveStages,
            executionMode: "inprocess",
            functionRouteInvoker: currentRouteInvoker(routes),
          });
      runId = created.runId;
      reason = result.reason;
      if (result.outcome !== "waiting") shadow?.currentFinished(result.reason);
    } else if (nextEngine && !scriptHasWait(script) && !scriptHasHold(script) && steps.length === 0) {
      const result = await runPipeline({
        owner: LOCAL_OWNER,
        agent,
        store,
        taskPath: SAMPLE_TASK,
        pipeline: pipelinePath(fixture),
        cwd: FIXTURES_ROOT,
        maxActiveStagesPerRun: maxActiveStages,
        executionMode: "inprocess",
        engine: "next",
        ...(browser !== undefined ? { browser } : {}),
      });
      runId = result.runId;
      reason = result.reason;
    } else if (nextEngine || scriptHasWait(script) || scriptHasHold(script) || steps.length > 0) {
      const managerOptions: ConstructorParameters<typeof RunManager>[0] = {
        entryOwner: LOCAL_OWNER,
        agent,
        store,
        cwd: FIXTURES_ROOT,
        executionMode: "inprocess",
        maxActiveStagesPerRun: maxActiveStages,
        ...(nextEngine ? { functionRouteInvoker: currentRouteInvoker(routes), engine: "next" as const } : {}),
        ...(browser !== undefined ? { browser } : {}),
      };
      const manager = new RunManager(managerOptions);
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
        const restarts = steps.filter((step) => step.op === "restart");
        // The first Host's run never ends: its process is gone. The new Host boots as `bootstrap.ts` does.
        const restarting = (async () => {
          for (const step of restarts) {
            await stalls.until(step.stageId);
            manager.stopAcceptingWork();
            manager.dropNextEngineLoops();
            const restarted = new RunManager(managerOptions);
            await restarted.reconcileOrphanedStages();
            await restarted.resumeNextEngineRuns();
            if (nextEngine) await untilTerminal(store, runId);
          }
        })();
        const [kinds] = await Promise.all([answering, abandoning, restarts.length > 0 ? restarting : started.done]);
        gates = countsOf(kinds);
        for (const step of steps) {
          if (step.op === "abandon" || step.op === "restart") continue;
          if (step.op === "feedback-decide") {
            const before = stageStamp(await store.readRun(LOCAL_OWNER, runId));
            const result = await manager.decideFeedbackLoop(runId, step.stageId, {
              decision: step.decision,
              ...(step.reason !== undefined ? { reason: step.reason } : {}),
            });
            // A 500 is the run failing after the decision (for example abandon), which is an outcome, not a harness error.
            if (!result.ok && result.status !== 500) throw new Error(result.reason);
            await untilDecisionSettled(store, runId, before, step.decision !== "extend");
            continue;
          }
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
          await untilLeftFailed(store, runId);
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
        ...(browser !== undefined ? { browser } : {}),
      });
      runId = result.runId;
      reason = result.reason;
    }
    const detail = await store.readRun(LOCAL_OWNER, runId);
    const finalDag = (await store.readRunMeta(LOCAL_OWNER, runId)).pipeline_dag ?? pipeline.dag;
    const stages: NormalisedRun["stages"] = {};
    const times = new Map<string, { started?: string; finished?: string }>();
    for (const node of finalDag.nodes) {
      const snapshot = detail.stages.find((s) => s.stage_id === node.id);
      const executions = await store.listStageExecutions(LOCAL_OWNER, runId, node.id);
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
    for (const [parent, child] of orderingPairs(finalDag)) {
      const a = times.get(parent);
      const b = times.get(child);
      if (a?.finished === undefined || b?.started === undefined) continue;
      if (Date.parse(a.finished) <= Date.parse(b.started)) happensBefore.push([parent, child]);
    }
    const parked = detail.waiting_kind === "feedback_loop_decision";
    const status = parked
      ? "waiting"
      : detail.status === "succeeded" || detail.status === "cancelled"
        ? detail.status
        : "failed";
    const haltReason = haltReasonOf(reason);
    const sessionModes = sessionModesOf(Object.fromEntries(keyed.sessionModes));
    const replays: Record<string, number> = {};
    for (const loop of await store.listFeedbackLoops(LOCAL_OWNER, runId)) {
      const count = (await store.listFeedbackReplays(LOCAL_OWNER, runId, loop.loop_id)).length;
      if (count > 0) replays[loop.source_stage_id] = count;
    }
    const shadow = engineShadowEnabled() ? await engineShadowDone(runId) : undefined;
    return {
      status,
      stages,
      happensBefore,
      gates,
      ...(haltReason !== undefined ? { haltReason } : {}),
      ...(Object.keys(sessionModes).length > 0 ? { sessionModes } : {}),
      ...(Object.keys(replays).length > 0 ? { replays } : {}),
      ...(shadow !== undefined ? { shadow } : {}),
    };
  } finally {
    // A run's last writes (browser session teardown, stage logs) can land just after it reports done: retry on ENOTEMPTY.
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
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
  routes?: ScriptedRoutes,
): Promise<{
  status: "succeeded" | "failed" | "cancelled" | "waiting";
  events: StoredRunEvent[];
  sessionModes: Record<string, string[]>;
}> {
  const queues = answerQueues(
    script,
    pipeline.dag.nodes.map((node) => node.id),
  );
  const { store, runId } = newRunStore();
  const sessionModes: Record<string, Array<string | undefined>> = {};
  const restarts = steps.filter((step) => step.op === "restart");
  if (restarts.length > 1) throw new Error("the harness runs at most one restart step");
  const stalls = new Stalls();
  const executor: StageExecutorPort = {
    async runAttempt({ stageInstanceId, attempt, signal, carry }) {
      (sessionModes[stageInstanceId] ??= []).push(carry?.sessionMode);
      const node = scriptedAttempt(script, stageInstanceId, attempt);
      if (node.status === "interrupted" && !stalls.has(stageInstanceId)) {
        stalls.mark(stageInstanceId);
        return neverSettles();
      }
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
    let host = new AbortController();
    const routePort = newRoutePort(routes);
    const engineInput = () => ({
      owner: LOCAL_OWNER,
      runId,
      pipeline,
      pipelineId: "fixture",
      revision: null,
      store: store as RunEventStore,
      executor,
      routes: routePort,
      clock,
      maxActiveStages,
      signal: host.signal,
    });
    const drive = async () => {
      let outcome = await runEngine(engineInput());
      while (outcome.status === "waiting") {
        if (answerFailure !== undefined) throw answerFailure;
        const seen = await store.read(LOCAL_OWNER, runId);
        if (openGates(seen).length === 0 && [...foldRunState(seen).instances.values()].some((i) => i.state === "feedback_pending")) {
          return outcome;
        }
        await until(async () => answerFailure !== undefined || openGates(await store.read(LOCAL_OWNER, runId)).length === 0);
        if (answerFailure !== undefined) throw answerFailure;
        outcome = await runEngine(engineInput());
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
    const restarting = (async () => {
      for (const step of restarts) {
        await stalls.until(step.stageId);
        host.abort(NEXT_ENGINE_PROCESS_DROP);
      }
    })();
    let outcome = (await Promise.all([drive(), abandoning, restarting]))[0];
    if (restarts.length > 0) {
      host = new AbortController();
      outcome = await drive();
    }
    if (answerFailure !== undefined) throw answerFailure;
    for (const step of steps) {
      if (step.op === "abandon" || step.op === "restart") continue;
      const at = clock();
      const action = {
        store,
        owner: LOCAL_OWNER,
        runId,
        stageInstanceId: step.stageId,
        at,
      };
      if (step.op === "feedback-decide") {
        await decideFeedbackLoop({
          store,
          owner: LOCAL_OWNER,
          runId,
          sourceStageId: step.stageId,
          decision: step.decision,
          ...(step.reason !== undefined ? { reason: step.reason } : {}),
          at,
        });
      } else if (step.op === "retry") await retryStage(action);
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
    if (
      outcome.status !== "succeeded" &&
      outcome.status !== "failed" &&
      outcome.status !== "cancelled" &&
      outcome.status !== "waiting"
    ) {
      throw new Error(`run parked: ${outcome.status}`);
    }
    return {
      status: outcome.status,
      events: await store.read(LOCAL_OWNER, runId),
      sessionModes: sessionModesOf(sessionModes),
    };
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
  routes?: ScriptedRoutes,
): Promise<NormalisedRun & { events: StoredRunEvent[] }> {
  const { status, events, sessionModes } = await newEngineLog(pipeline, script, maxActiveStages, steps, routes);
  const folded = foldRunState(events);
  const finalDag = effectiveDag(pipeline, events);
  const stages: NormalisedRun["stages"] = {};
  for (const node of finalDag.nodes) {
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
  const halt = foldRunState(events).halt;
  const replays: Record<string, number> = {};
  for (const { event } of events) {
    if (event.type === "LoopSendBackAccepted") replays[event.sourceId] = (replays[event.sourceId] ?? 0) + 1;
  }
  const happensBefore: Array<[string, string]> = [];
  for (const [parent, child] of orderingPairs(finalDag)) {
    const a = finishedAt.get(parent);
    const b = scheduledAt.get(child);
    if (a !== undefined && b !== undefined && a < b) happensBefore.push([parent, child]);
  }
  return {
    status,
    stages,
    happensBefore,
    gates: countsOf(kinds),
    ...(halt !== undefined ? { haltReason: halt.reason } : {}),
    ...(Object.keys(sessionModes).length > 0 ? { sessionModes } : {}),
    ...(Object.keys(replays).length > 0 ? { replays } : {}),
    events,
  };
}

/** The current engine refused to start the run (validation or preflight with the sample task); not a disagreement. */
export function isPreRunRejection(error: unknown): boolean {
  return error instanceof PipelineValidationError || error instanceof PipelinePreflightError;
}
