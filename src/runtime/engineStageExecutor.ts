import type { ProviderErrorDetail } from "../types/providerError.js";
import type { OperatorActor } from "../types/operatorActor.js";
import type { SchedulingHalt } from "./workGate.js";
import type { MemoryStorePort } from "../memory/store.js";
import { RUN_CANCELLED_REASON } from "../engine/engineLoop.js";
import { STAGE_ABANDONED_REASON } from "../engine/decide.js";
import type { StageHandle, StagePort } from "../agent/port.js";
import { isStageTimeoutReason } from "../agent/stageTimeout.js";
import type { StageBrowserSupport } from "../browser/browserHost.js";
import type { ArtifactHostServices } from "../artifacts/bindingQuery.js";
import type { ChannelHost } from "../channels/host.js";
import type { AttemptOutcome, OpenedGate, StageExecutorPort } from "../engine/engineLoop.js";
import type { AttemptCarry, GateAnswer } from "../engine/decide.js";
import { COMPLETION_VERIFICATION_FAILURE_PREFIX } from "../types/completion.js";
import type { StageEnvelope } from "../types/envelope.js";
import type { LoadedPipeline } from "../types/pipeline.js";
import type { LoadedStageConfig } from "../types/stage.js";
import type { TaskFile } from "../types/task.js";
import type { RunPipelineDagSnapshot, RunStore } from "../runstore/port.js";
import { definitionIdForInstance } from "../runstore/stageInstanceId.js";
import { attemptSessionPath } from "../runstore/workspaceLayout.js";
import { stageBindingEnvFromRun } from "./stageRoots.js";
import { defaultStageBrowserSupport } from "../browser/stageBrowserEnv.js";
import { storedBrowserOwners } from "./browserOwners.js";
import { createFeedbackScheduleState } from "./feedbackLoopSchedule.js";
import type { FunctionRouteInvoker } from "./functionRoute.js";
import type { ReplayScheduleHandle } from "./replayLifecycle.js";
import { launchStageAttempt, type StageAttemptActiveCount } from "./stageAttemptLaunch.js";
import { attemptContext } from "./stageAttemptContext.js";
import { openStageAttempt, type OperatorCatalog } from "./stageAttemptBootstrap.js";
import type { StageExecutionMode } from "./stageConcurrency.js";
import type { StageProcessLauncher } from "./stageProcessLauncher.js";
import { isRunStageWaiting, runStage } from "./stageRunner.js";
import { readCompletionCandidateEnvelope } from "./verifiedStageExecution.js";
import type { StageHitlController } from "../hitl/controller.js";
import { buildStageConfigById } from "./envelopeRouting.js";
import type { OwnerScope } from "../owner/ownerScope.js";

export type EngineStageExecutorDeps = {
  /** Who abandoned a stage, or cancelled the run, for the failure the stopped session records. */
  abandonActor?: (stageId: string) => OperatorActor | undefined;
  cancelActor?: () => OperatorActor | undefined;
  agent: StagePort;
  store: RunStore;
  runId: string;
  workspaceDir: string;
  loaded: LoadedPipeline;
  task: TaskFile;
  getDag: () => Promise<RunPipelineDagSnapshot>;
  executionMode: StageExecutionMode;
  factoryCwd: string;
  checkoutRoot?: string;
  hitl?: StageHitlController;
  operatorCatalog?: OperatorCatalog;
  browser?: StageBrowserSupport;
  /** The run's owner: every store call for the run passes it. */
  owner: import("../owner/ownerScope.js").OwnerScope;
  entryOwner: import("../owner/ownerScope.js").OwnerScope;
  artifacts?: ArtifactHostServices;
  /** Host memories. Default: the folders under `$STAGEFLOW_HOME`. */
  memories?: MemoryStorePort;
  channelHost?: ChannelHost;
  skipGates?: boolean;
  stageProcessLauncher?: StageProcessLauncher;
  functionRouteInvoker?: FunctionRouteInvoker;
  stageBinding: ReturnType<typeof stageBindingEnvFromRun>;
};

type Captured =
  | { kind: "success"; envelope: StageEnvelope }
  | { kind: "failure"; reason: string; envelope?: StageEnvelope; providerError?: ProviderErrorDetail };

export function createEngineStageExecutor(deps: EngineStageExecutorDeps): StageExecutorPort {
  const parked = new Map<string, StageHandle>();
  return {
    runAttempt: (input) =>
      runCaptured(deps, parked, input.stageInstanceId, input.attempt, input.carry, input.signal),
    resumeAttempt: (input) => resumeCaptured(deps, parked, input),
  };
}

async function runCaptured(
  deps: EngineStageExecutorDeps,
  parked: Map<string, StageHandle>,
  stageId: string,
  attempt: number,
  carry: AttemptCarry | undefined,
  signal: AbortSignal,
): Promise<AttemptOutcome> {
  await ensureAttemptRow(deps.store, deps.owner, deps.runId, stageId, attempt);
  if (carry?.guidance !== undefined && carry.guidance.trim() !== "") {
    await deps.store.appendStageEvent(
      deps.owner,
      deps.runId,
      stageId,
      { event: "manual_recovery_requested", guidance: carry.guidance },
      { attempt },
    );
  }
  const dag = await deps.getDag();
  const states = new Map<string, "pending" | "active" | "waiting" | "succeeded" | "failed" | "skipped">();
  const activeCount: StageAttemptActiveCount = { n: 1 };
  let captured: Captured | undefined;
  // The attempt's stop (the run cancelled, or its stage abandoned) stops the session it opened: a stage run in the
  // Host through the abort the launch registers, one in a worker process through the launcher.
  const halt: SchedulingHalt = { halted: false, hostShutdown: false };
  const stopSession = (): void => {
    if (signal.reason !== RUN_CANCELLED_REASON && signal.reason !== STAGE_ABANDONED_REASON) return;
    halt.halted = true;
    if (signal.reason === STAGE_ABANDONED_REASON) {
      const actor = deps.abandonActor?.(stageId);
      halt.abandoned = new Map([[stageId, { reason: STAGE_ABANDONED_REASON, ...(actor ? { actor } : {}) }]]);
    } else {
      const actor = deps.cancelActor?.();
      halt.cancelled = actor ? { actor } : {};
    }
    for (const abort of halt.stageAborts?.values() ?? []) abort.abort(signal.reason);
    void deps.stageProcessLauncher?.cancelStage(deps.runId, stageId).catch(() => undefined);
  };
  if (!signal.aborted) signal.addEventListener("abort", stopSession, { once: true });
  try {
  await launchStageAttempt({
    stageId,
    dag,
    stageById: buildStageConfigById(deps.loaded),
    states,
    activeCount,
    resolveLaunchAttempt: async () => attempt,
    browserOf: () => deps.browser ?? defaultStageBrowserSupport(storedBrowserOwners(deps.store, deps.entryOwner)),
    store: deps.store,
    run: { owner: deps.owner, runId: deps.runId, workspaceDir: deps.workspaceDir },
    executionMode: deps.executionMode,
    factoryCwd: deps.factoryCwd,
    loaded: deps.loaded,
    stageBinding: deps.stageBinding,
    prepared: {
      operatorCatalog: deps.operatorCatalog,
      skipGates: deps.skipGates,
      browser: deps.browser,
      artifacts: deps.artifacts,
      memories: deps.memories,
      channelHost: deps.channelHost,
    },
    agent: deps.agent,
    task: deps.task,
    checkoutRoot: deps.checkoutRoot,
    hitl: deps.hitl,
    feedbackSchedule: scheduleFor(stageId, attempt, carry),
    schedulingHalt: signal.aborted ? { halted: true, hostShutdown: true } : halt,
    stageProcessLauncher: deps.stageProcessLauncher,
    functionRouteInvoker: deps.functionRouteInvoker,
    workerMode: deps.executionMode !== "process",
    onHandle: (handle) => {
      parked.set(`${stageId}#${attempt}`, handle);
    },
    onStageSuccess: async (_stageId, envelope) => {
      captured = { kind: "success", envelope };
    },
    onStageFailure: async (_stageId, reason, envelope, providerError) => {
      captured = { kind: "failure", reason, envelope, providerError };
    },
    handlePostSuccessError: async (_stageId, reason) => {
      captured = { kind: "failure", reason };
    },
    noteLoginCompleted: async () => undefined,
    noteBlockedBrowserStage: async () => false,
    retryBlockedStage: async () => false,
    notifyRetryRootTerminal: () => undefined,
  });
  } finally {
    signal.removeEventListener("abort", stopSession);
  }
  if (signal.aborted) return { status: "failed", reason: "run cancelled", code: "CANCELLED" };
  if (states.get(stageId) === "waiting") {
    return { status: "waiting", gates: await openGates(deps, stageId, attempt) };
  }
  parked.delete(`${stageId}#${attempt}`);
  return captured === undefined
    ? { status: "failed", reason: "stage produced no outcome", code: "EXECUTOR_ERROR" }
    : toOutcome(deps, stageId, attempt, captured);
}

async function resumeCaptured(
  deps: EngineStageExecutorDeps,
  parked: Map<string, StageHandle>,
  input: {
    stageInstanceId: string;
    attempt: number;
    mode: "answers" | "continue";
    answers: GateAnswer[];
    signal: AbortSignal;
  },
): Promise<AttemptOutcome> {
  const parkedHandle = parked.get(`${input.stageInstanceId}#${input.attempt}`);
  if (parkedHandle !== undefined && deps.executionMode !== "process") {
    if (input.mode === "answers") {
      for (const gate of input.answers) {
        await deps.store.appendStageEvent(
          deps.owner,
          deps.runId,
          input.stageInstanceId,
          { event: "operator_answer", promptId: gate.gateId, answer: gate.answer as never },
          { attempt: input.attempt },
        );
      }
      await appendResumed(deps, input.stageInstanceId, input.attempt);
      const answer = input.answers[0]?.answer;
      if (answer !== undefined) parkedHandle.deliverAnswer(answer as never);
    }
    const dag = await deps.getDag();
    const stage = buildStageConfigById(deps.loaded).get(definitionIdForInstance(dag, input.stageInstanceId));
    if (stage === undefined) return { status: "failed", reason: `stage config missing for "${input.stageInstanceId}"` };
    const result = await runStage({
      owner: deps.owner,
      agent: deps.agent,
      store: deps.store,
      runId: deps.runId,
      stage,
      stageId: input.stageInstanceId,
      task: deps.task,
      dag,
      checkoutRoot: deps.checkoutRoot,
      workspaceDir: deps.workspaceDir,
      hitl: deps.hitl,
      skipStarted: true,
      existingHandle: parkedHandle,
      attemptCtx: attemptContext(input.attempt),
      factoryCwd: deps.factoryCwd,
      operatorCatalog: deps.operatorCatalog,
      skipGates: deps.skipGates,
      workerMode: true,
      keepHandleOnWait: true,
      ...(deps.browser !== undefined ? { browser: deps.browser } : {}),
      ...(deps.artifacts !== undefined ? { artifacts: deps.artifacts } : {}),
      ...(deps.memories !== undefined ? { memories: deps.memories } : {}),
      ...(deps.channelHost !== undefined ? { channelHost: deps.channelHost } : {}),
      ...(deps.functionRouteInvoker !== undefined ? { functionRouteInvoker: deps.functionRouteInvoker } : {}),
    });
    if (input.signal.aborted) return { status: "failed", reason: "run cancelled", code: "CANCELLED" };
    if (isRunStageWaiting(result)) {
      return { status: "waiting", gates: await openGates(deps, input.stageInstanceId, input.attempt) };
    }
    parked.delete(`${input.stageInstanceId}#${input.attempt}`);
    if (!result.ok) {
      return toOutcome(deps, input.stageInstanceId, input.attempt, {
        kind: "failure",
        reason: result.reason ?? "stage failed",
        envelope: result.envelope,
        providerError: result.providerError,
      });
    }
    if (result.envelope === undefined) return { status: "failed", reason: "stage produced no envelope" };
    return { status: "succeeded", envelope: result.envelope };
  }
  const dag = await deps.getDag();
  const stage = buildStageConfigById(deps.loaded).get(definitionIdForInstance(dag, input.stageInstanceId));
  if (stage === undefined) {
    return { status: "failed", reason: `stage config missing for "${input.stageInstanceId}"` };
  }
  await appendResumed(deps, input.stageInstanceId, input.attempt);
  try {
    if (deps.executionMode === "process") {
      return await resumeProcess(deps, stage, dag, input);
    }
    const opened = await openStageAttempt({
      owner: deps.owner,
      agent: deps.agent,
      store: deps.store,
      runId: deps.runId,
      stage,
      stageId: input.stageInstanceId,
      task: deps.task,
      dag,
      checkoutRoot: deps.checkoutRoot,
      workspaceDir: deps.workspaceDir,
      factoryCwd: deps.factoryCwd,
      attemptCtx: attemptContext(input.attempt),
      operatorCatalog: deps.operatorCatalog,
      ...(deps.artifacts !== undefined ? { artifacts: deps.artifacts } : {}),
      ...(deps.memories !== undefined ? { memories: deps.memories } : {}),
      ...(deps.channelHost !== undefined ? { channelHost: deps.channelHost } : {}),
      ...(input.mode === "continue"
        ? {
            sessionMode: "timeout_resume" as const,
            resumeToken: attemptSessionPath(deps.workspaceDir, input.stageInstanceId, input.attempt),
          }
        : {}),
      onActivity: (event) => {
        void deps.store.appendStageEvent(deps.owner, deps.runId, input.stageInstanceId, event, { attempt: input.attempt });
      },
    });
    if (!opened.ok) {
      await failIfStillResumed(deps, input.stageInstanceId, input.attempt, opened.reason);
      return { status: "failed", reason: opened.reason };
    }
    if (input.mode === "answers") {
      const answer = input.answers[0]?.answer;
      if (answer !== undefined) opened.handle.deliverAnswer(answer as never);
    }
    const result = await runStage({
      owner: deps.owner,
      agent: deps.agent,
      store: deps.store,
      runId: deps.runId,
      stage,
      stageId: input.stageInstanceId,
      task: deps.task,
      dag,
      checkoutRoot: deps.checkoutRoot,
      workspaceDir: deps.workspaceDir,
      hitl: deps.hitl,
      skipStarted: true,
      existingHandle: opened.handle,
      attemptCtx: attemptContext(input.attempt),
      factoryCwd: deps.factoryCwd,
      operatorCatalog: deps.operatorCatalog,
      skipGates: deps.skipGates,
      workerMode: true,
      ...(deps.browser !== undefined ? { browser: deps.browser } : {}),
      ...(deps.artifacts !== undefined ? { artifacts: deps.artifacts } : {}),
      ...(deps.memories !== undefined ? { memories: deps.memories } : {}),
      ...(deps.channelHost !== undefined ? { channelHost: deps.channelHost } : {}),
      ...(deps.functionRouteInvoker !== undefined ? { functionRouteInvoker: deps.functionRouteInvoker } : {}),
    });
    if (input.signal.aborted) return { status: "failed", reason: "run cancelled", code: "CANCELLED" };
    if (isRunStageWaiting(result)) {
      return { status: "waiting", gates: await openGates(deps, input.stageInstanceId, input.attempt) };
    }
    if (!result.ok) {
      return toOutcome(deps, input.stageInstanceId, input.attempt, {
        kind: "failure",
        reason: result.reason ?? "stage failed",
        envelope: result.envelope,
        providerError: result.providerError,
      });
    }
    if (result.envelope === undefined) {
      await failIfStillResumed(deps, input.stageInstanceId, input.attempt, "stage produced no envelope");
      return { status: "failed", reason: "stage produced no envelope" };
    }
    return { status: "succeeded", envelope: result.envelope };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    await failIfStillResumed(deps, input.stageInstanceId, input.attempt, reason);
    return { status: "failed", reason };
  }
}

async function resumeProcess(
  deps: EngineStageExecutorDeps,
  stage: LoadedStageConfig,
  dag: RunPipelineDagSnapshot,
  input: {
    stageInstanceId: string;
    attempt: number;
    mode: "answers" | "continue";
    answers: GateAnswer[];
  },
): Promise<AttemptOutcome> {
  const launcher = deps.stageProcessLauncher;
  if (launcher === undefined) {
    const reason = "stage process launcher is not configured";
    await failIfStillResumed(deps, input.stageInstanceId, input.attempt, reason);
    return { status: "failed", reason };
  }
  const launchResult = await launcher.launch({
    runId: deps.runId,
    owner: deps.entryOwner,
    stageId: input.stageInstanceId,
    rootDir: deps.factoryCwd,
    factoryCwd: deps.factoryCwd,
    pipelineId: deps.loaded.pipeline.id,
    stage,
    workspaceDir: deps.workspaceDir,
    attempt: input.attempt,
    env: deps.stageBinding.env,
    bindingKind: deps.stageBinding.kind,
    model: stage.model,
    mode: input.mode === "continue" ? "timeout_resume" : "resume",
    sessionFilePath: attemptSessionPath(deps.workspaceDir, input.stageInstanceId, input.attempt),
    ...(input.mode === "answers" && input.answers[0] !== undefined
      ? { resumeAnswer: input.answers[0].answer }
      : {}),
    ...(deps.operatorCatalog !== undefined ? { operatorCatalog: deps.operatorCatalog } : {}),
    ...(deps.skipGates ? { skipGates: true } : {}),
  });
  if (launchResult.type === "waiting") {
    return { status: "waiting", gates: await openGates(deps, input.stageInstanceId, input.attempt) };
  }
  if (launchResult.type === "succeeded") {
    try {
      return { status: "succeeded", envelope: await deps.store.readEnvelope(deps.owner, deps.runId, input.stageInstanceId) };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      await failIfStillResumed(deps, input.stageInstanceId, input.attempt, reason);
      return { status: "failed", reason };
    }
  }
  await failIfStillResumed(deps, input.stageInstanceId, input.attempt, launchResult.reason);
  return toOutcome(deps, input.stageInstanceId, input.attempt, {
    kind: "failure",
    reason: launchResult.reason,
    providerError: launchResult.providerError,
  });
}

/** The stage reads as running again; without this an answered stage stays `waiting_for_input`. */
async function appendResumed(deps: EngineStageExecutorDeps, stageId: string, attempt: number): Promise<void> {
  await deps.store.appendStageEvent(deps.owner, deps.runId, stageId, { event: "resumed" }, { attempt });
}

async function failIfStillResumed(
  deps: EngineStageExecutorDeps,
  stageId: string,
  attempt: number,
  reason: string,
): Promise<void> {
  const events = await deps.store.listStageEvents(deps.owner, deps.runId, stageId, attempt).catch(() => []);
  let last: string | undefined;
  for (const event of events) {
    if (
      event.event === "started" ||
      event.event === "resumed" ||
      event.event === "waiting_for_input" ||
      event.event === "succeeded" ||
      event.event === "failed" ||
      event.event === "interrupted" ||
      event.event === "skipped"
    ) {
      last = event.event;
    }
  }
  if (last !== "resumed") return;
  await deps.store.appendStageEvent(
    deps.owner,
    deps.runId,
    stageId,
    { event: "failed", reason },
    { attempt },
  );
}

async function toOutcome(
  deps: EngineStageExecutorDeps,
  stageId: string,
  attempt: number,
  captured: Captured,
): Promise<AttemptOutcome> {
  if (captured.kind === "success") return { status: "succeeded", envelope: captured.envelope };
  const reason = captured.reason;
  const verify =
    reason.startsWith(COMPLETION_VERIFICATION_FAILURE_PREFIX) ||
    reason.startsWith("Completion verification failed");
  const envelope =
    captured.kind === "failure"
      ? captured.envelope ??
        (verify ? await readCompletionCandidateEnvelope(deps.workspaceDir, stageId, attempt) : undefined)
      : undefined;
  if (verify && envelope !== undefined) {
    const checks = await deps.store.listVerificationCheckResults(deps.owner, deps.runId, stageId, attempt).catch(() => []);
    const failedChecks = checks.filter((check) => check.status === "failed");
    return {
      status: "verify_failed",
      envelope,
      reason,
      ...(failedChecks.length > 0 ? { failedChecks } : {}),
    };
  }
  return {
    status: "failed",
    reason,
    ...(captured.providerError !== undefined ? { providerError: captured.providerError } : {}),
    ...(isStageTimeoutReason(reason) ? { code: "STAGE_TIMEOUT" } : {}),
  };
}

async function openGates(
  deps: EngineStageExecutorDeps,
  stageId: string,
  attempt: number,
): Promise<OpenedGate[]> {
  const events = await deps.store.listStageEvents(deps.owner, deps.runId, stageId, attempt).catch(() => []);
  const answered = new Set(
    events.flatMap((event) => (event.event === "operator_answer" ? [event.promptId] : [])),
  );
  const gates: OpenedGate[] = [];
  for (const event of events) {
    if (event.event !== "operator_prompt" || answered.has(event.prompt.id)) continue;
    gates.push({ gateId: event.prompt.id, kind: event.prompt.kind, prompt: event.prompt });
  }
  return gates;
}

async function ensureAttemptRow(
  store: RunStore,
  owner: OwnerScope,
  runId: string,
  stageId: string,
  attempt: number,
): Promise<void> {
  const latest = await store.getLatestStageExecution(owner, runId, stageId).catch(() => null);
  let current = latest?.attempt ?? 0;
  while (current < attempt) {
    const created = await store.createStageExecution(owner, runId, stageId);
    if (created.attempt <= current) break;
    current = created.attempt;
  }
}

function scheduleFor(
  stageId: string,
  attempt: number,
  carry: AttemptCarry | undefined,
): ReplayScheduleHandle {
  const feedback = createFeedbackScheduleState();
  if (carry?.feedback === undefined && carry?.sessionMode === undefined) return { feedback };
  feedback.launchAttemptByStageId.set(stageId, attempt);
  if (carry.feedback !== undefined) feedback.contextsByStageId.set(stageId, carry.feedback);
  if (carry.sessionMode !== undefined) feedback.sessionModeByStageId.set(stageId, carry.sessionMode);
  const prior = carry.feedback?.prior_stage_attempt;
  if (typeof prior === "number") feedback.priorAttemptByStageId.set(stageId, prior);
  return { feedback };
}
