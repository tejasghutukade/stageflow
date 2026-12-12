import { Effect } from "effect";
import { runEffect } from "../effect/runEffect.js";
import { RunStoreService, runStoreFromInstance } from "../runstore/runStoreEffect.js";
import type { StagePort } from "../agent/port.js";
import { normalizeForkChoice } from "../envelope/forkChoice.js";
import { refreshRunDiskUsage } from "../runstore/diskUsage.js";
import type { RunPipelineDagSnapshot, RunStore, StageSnapshot } from "../runstore/port.js";
import {
  buildPipelineDagSnapshotFromLoaded,
  instancesOfDefinition,
} from "../runstore/pipelineDagSnapshot.js";
import { stageFunctionCallPlace } from "../functions/stageCall.js";
import {
  defaultStageBrowserSupport,
  resolveStageBrowserEnv,
} from "../browser/stageBrowserEnv.js";
import type { StageBrowserSupport } from "../browser/browserHost.js";
import { runOwnerScope } from "../browser/ownerScope.js";
import { storedBrowserOwners } from "./browserOwners.js";
import { isSiteBlockedReport } from "../browser/siteBlocked.js";
import type { StageBrowserConfig } from "../types/stage.js";
import { profileMetaFor, recordProfileSession, stageSites } from "../browser/profileMeta.js";
import type { ArtifactHostServices } from "../artifacts/bindingQuery.js";
import type { ChannelHost } from "../channels/host.js";
import { readStageHandoff } from "../browser/stageHandoff.js";
import {
  teardownRunBrowsers,
  teardownStageBrowser,
} from "../browser/browserTeardown.js";
import { isHumanLoginStage } from "../browser/humanLogin.js";
import { createRunLiveness } from "../browser/runLiveness.js";
import {
  acquireStageProfile,
  profileWaitingMessage,
} from "../browser/stageProfileLock.js";
import { definitionIdForInstance } from "../runstore/stageInstanceId.js";
import type { StageEnvelope } from "../types/envelope.js";
import type {
  LoadedPipeline,
  NeedTerminalState,
  ResolvedPipelineDag,
} from "../types/pipeline.js";
import type { TaskFile } from "../types/task.js";
import {
  cloneFailureContinuesSchedule,
  cloneRetryDownstream,
  cloneFailFastSkipIds,
  cloneScheduleAllowsRun,
  failureIsAccepted,
  isCloneInstance,
  mint,
  protectedClonableChildIds,
  sequentialLaterCloneIds,
  skipRejectedNeedDependents,
} from "./cloneSchedule.js";
import {
  buildCompletedEnvelopesFromRun,
  buildStageConfigById,
} from "./envelopeRouting.js";
import {
  classifyInboundAfterSuccess,
  isEagerSingleParentIfSkip,
  joinAllowsRun,
  pickStalledJoinSkips,
  type StageScheduleState,
} from "../config/joinReadiness.js";
import {
  cloneCatalogId,
  commitFunctionRoute,
  functionSelectionReleases,
  loadFunctionRouteSelections,
  routingFailureText,
  type FunctionRouteInvoker,
  type FunctionRouteSelections,
} from "./functionRoute.js";
import { reopenRunnableSkippedStages, persistReopenedStages } from "./reopenSkipped.js";
import type {
  FeedbackLoopDecisionInput,
  ResolveFeedbackLoopDecisionResult,
} from "./feedbackLoopDecision.js";
import {
  forkChoicePreservesReplaySource,
  forkCohortMapsFromStore,
  mintCohortForFanout,
} from "./forkGeneration.js";
import {
  activeReplayId,
  activeSourceStageId,
  applySendBack,
  createReplaySchedule,
  hydrateFromStore,
  isHeld,
  launchAttemptFor,
  launchFor,
  noteActiveCohort,
  onContinued,
  onRouteStageFailed,
  onRouteStageRunning,
  onRouteStageSucceeded,
  rebindRouteAttempts,
  resolveDecision,
  type ReplayScheduleHandle,
} from "./replayLifecycle.js";
import { WAIT_WITHOUT_WORKER_DISPATCH } from "../hitl/waitSupport.js";
import type { PipelineRunResult } from "./pipelineRunner.js";
import { reclaimWorkspaceOnRunSucceeded } from "./repositoryMaterialize.js";
import { syncRunStatusFromStages } from "./stageRecovery.js";
import type { StageProcessLauncher } from "./stageProcessLauncher.js";
import type { StageExecutionMode } from "./stageConcurrency.js";
import { buildInprocessStageEnv, workerFallbackReason } from "./inprocessStage.js";
import { logger } from "../logging/logger.js";
import type { SchedulingHalt } from "./workGate.js";
import { runStage, isRunStageWaiting } from "./stageRunner.js";
import type { StageHitlController } from "../hitl/controller.js";
import { attemptContext, resumeSessionFilePath } from "./stageAttemptContext.js";
import type { OperatorCatalog } from "./stageAttemptBootstrap.js";
import { stageBindingEnvFromRun } from "./stageRoots.js";
import {
  prepareResumeAttemptHome,
  secretUnavailableMessage,
} from "./resumeAttemptPrep.js";
import { finaliseStoredRunManifest } from "../runstore/runManifest.js";

/** A stage blocked by a site gets one more attempt, in the operator's own browser. */
const BLOCKED_STAGE_MAX_ATTEMPTS = 2;

type SchedulerHalt = Partial<SchedulingHalt> & { halted: boolean };

type SchedulerPreparedPipeline = {
  task: TaskFile;
  loaded: LoadedPipeline;
  run: { runId: string; workspaceDir: string };
  agent: StagePort;
  store: RunStore;
  cwd: string;
  projectRoot?: string;
  checkoutRoot?: string;
  hitl?: StageHitlController;
  operatorCatalog?: OperatorCatalog;
  skipGates?: boolean;
  browser?: StageBrowserSupport;
  artifacts?: ArtifactHostServices;
  channelHost?: ChannelHost;
};

export type { SchedulerPreparedPipeline };

type RetryContext = {
  retryRoots: Map<string, number>;
};

export type RetryMutationQueue = {
  enqueue(stageId: string, attempt: number): Promise<void>;
  drainPending(apply: (stageId: string, attempt: number) => void): void;
  pendingStageIds(): ReadonlySet<string>;
};

export type RetryRootTerminalOutcome = "succeeded" | "failed" | "skipped";

export type OnRetryRootTerminal = (
  stageId: string,
  attempt: number,
  outcome: RetryRootTerminalOutcome,
) => void;

type HasWorkOutsideBranchContext = {
  retryRoots?: ReadonlyMap<string, number>;
  pendingDeltaStageIds?: ReadonlySet<string>;
};

export type { StageScheduleState };

export type HydratedSchedule = {
  states: Map<string, StageScheduleState>;
  completedEnvelopes: Map<string, StageEnvelope>;
  schedulingHalted: boolean;
  firstFailureReason: string | undefined;
  dag?: RunPipelineDagSnapshot;
};

function asDagSnapshot(dag: ResolvedPipelineDag): RunPipelineDagSnapshot {
  const snapshot = dag as RunPipelineDagSnapshot;
  if (Array.isArray(snapshot.stage_ids)) return snapshot;
  return {
    ...dag,
    stage_ids: dag.nodes.map((n) => n.id),
  };
}

function synthesizedFailureEnvelope(reason: string): StageEnvelope {
  return { status: "failure", summary: reason, artifacts: [] };
}

export function snapshotToScheduleState(
  snap: { status: StageSnapshot["status"] },
  overrides: ReadonlyMap<string, StageScheduleState>,
  stageId: string,
  executionMode?: StageExecutionMode,
): StageScheduleState {
  const override = overrides.get(stageId);
  if (override !== undefined) return override;
  switch (snap.status) {
    case "succeeded":
      return "succeeded";
    case "failed":
      return "failed";
    case "running":
      return "active";
    case "waiting_for_input":
      return executionMode === "process" ? "waiting" : "active";
    case "interrupted":
      return "waiting";
    case "skipped":
      return "skipped";
    default:
      return "pending";
  }
}

export async function hydrateScheduleFromStore(
  store: RunStore,
  runId: string,
  dag: ResolvedPipelineDag,
  executionMode: StageExecutionMode = "process",
): Promise<HydratedSchedule> {
  const runDetail = await store.readRun(runId);
  const meta = await store.readRunMeta(runId);
  const resolvedDag = meta.pipeline_dag ?? asDagSnapshot(dag);

  const states = new Map<string, StageScheduleState>();
  for (const node of resolvedDag.nodes) {
    states.set(node.id, "pending");
  }

  const completedEnvelopes = await buildCompletedEnvelopesFromRun(
    store,
    runId,
    runDetail.stages,
    resolvedDag,
  );
  let schedulingHalted = false;
  const overrides = new Map<string, StageScheduleState>();

  for (const snap of runDetail.stages) {
    const state = snapshotToScheduleState(
      snap,
      overrides,
      snap.stage_id,
      executionMode,
    );
    states.set(snap.stage_id, state);
  }
  for (const [stageId, state] of states) {
    if (state !== "failed") continue;
    if (
      cloneFailureContinuesSchedule(resolvedDag, stageId, completedEnvelopes)
    ) {
      continue;
    }
    if (failureIsAccepted(resolvedDag, stageId, states)) continue;
    schedulingHalted = true;
  }

  const functionSelections = await loadFunctionRouteSelections(store, runId, resolvedDag);
  await reopenRunnableSkippedStages(
    store,
    runId,
    resolvedDag,
    states,
    completedEnvelopes,
    functionSelections,
  );

  return {
    states,
    completedEnvelopes,
    schedulingHalted,
    firstFailureReason: undefined,
    dag: resolvedDag,
  };
}

export async function hydrateScheduleForRetryRoots(
  store: RunStore,
  runId: string,
  dag: ResolvedPipelineDag,
  retryStageIds: string[],
): Promise<HydratedSchedule> {
  const runDetail = await store.readRun(runId);
  const meta = await store.readRunMeta(runId);
  const resolvedDag = meta.pipeline_dag ?? asDagSnapshot(dag);
  const completedEnvelopes = await buildCompletedEnvelopesFromRun(
    store,
    runId,
    runDetail.stages,
    resolvedDag,
  );
  const downstream = cloneRetryDownstream(resolvedDag, retryStageIds);
  for (const rootId of retryStageIds) {
    for (const id of sequentialLaterCloneIds(
      resolvedDag,
      rootId,
      completedEnvelopes,
    )) {
      downstream.add(id);
    }
  }
  const retryRootSet = new Set(retryStageIds);
  const { supersededCloneIds } = await forkCohortMapsFromStore(store, runId);

  const states = new Map<string, StageScheduleState>();
  for (const node of resolvedDag.nodes) {
    states.set(node.id, "pending");
  }

  const overrides = new Map<string, StageScheduleState>();
  for (const rootId of retryStageIds) {
    if (supersededCloneIds.has(rootId)) continue;
    overrides.set(rootId, "pending");
  }
  for (const id of downstream) {
    if (supersededCloneIds.has(id)) continue;
    overrides.set(id, "pending");
  }

  for (const snap of runDetail.stages) {
    const id = snap.stage_id;
    const state = snapshotToScheduleState(snap, overrides, id, "process");
    states.set(id, state);
    if (retryRootSet.has(id) || downstream.has(id)) {
      completedEnvelopes.delete(id);
    }
  }

  const skippedToReopen: string[] = [];
  const skipStates = new Map<string, StageScheduleState>();
  for (const snap of runDetail.stages) {
    const id = snap.stage_id;
    if (supersededCloneIds.has(id)) continue;
    if (snap.status !== "skipped") continue;
    if (!retryRootSet.has(id) && !downstream.has(id)) continue;
    skippedToReopen.push(id);
    skipStates.set(id, "skipped");
  }
  await persistReopenedStages(store, runId, skippedToReopen, skipStates);

  return {
    states,
    completedEnvelopes,
    schedulingHalted: false,
    firstFailureReason: undefined,
    dag: resolvedDag,
  };
}

export async function hydrateScheduleForRetry(
  store: RunStore,
  runId: string,
  dag: ResolvedPipelineDag,
  retryStageId: string,
): Promise<HydratedSchedule> {
  return hydrateScheduleForRetryRoots(store, runId, dag, [retryStageId]);
}

export type ResumeRunOptions = {
  prepared: SchedulerPreparedPipeline;
  maxActiveStagesPerRun: number;
  resumeFromStageId: string;
  initialPrior?: StageEnvelope | null;
  executionMode?: StageExecutionMode;
  stageProcessLauncher?: StageProcessLauncher;
  schedulingHalt?: SchedulerHalt;
  functionRouteInvoker?: FunctionRouteInvoker;
};

/** Refuses to overwrite a cancelled run (KTD7). */
export async function writeTerminalRunStatus(
  store: RunStore,
  runId: string,
  status: "succeeded" | "failed",
): Promise<void> {
  const meta = await store.readRunMeta(runId);
  if (meta.status === "cancelled") return;
  await runEffect(
    Effect.gen(function* () {
      const runStore = yield* RunStoreService;
      yield* runStore.updateRunStatus(runId, status);
    }).pipe(Effect.provide(runStoreFromInstance(store))),
  );
  await finaliseStoredRunManifest(store, runId).catch(() => undefined);
  await refreshRunDiskUsage(store, runId).catch(() => undefined);
  if (status === "succeeded") {
    await reclaimWorkspaceOnRunSucceeded(store, runId);
  }
}

export async function resumeRun(
  options: ResumeRunOptions,
): Promise<PipelineRunResult> {
  const { prepared, resumeFromStageId, initialPrior } = options;
  const meta = await prepared.store.readRunMeta(prepared.run.runId);
  const dag =
    meta.pipeline_dag ?? buildPipelineDagSnapshotFromLoaded(prepared.loaded);
  const downstream = dag.childrenOf[resumeFromStageId];
  if (downstream?.length) {
    return runPipelineDag(options);
  }

  const executionMode = options.executionMode ?? "process";
  const hydrated = await hydrateScheduleFromStore(
    prepared.store,
    prepared.run.runId,
    dag,
    executionMode,
  );
  hydrated.states.set(resumeFromStageId, "succeeded");
  if (initialPrior !== undefined && initialPrior !== null) {
    hydrated.completedEnvelopes.set(resumeFromStageId, initialPrior);
  }

  const hasActive = [...hydrated.states.values()].some((s) => s === "active");
  if (hasActive) {
    return {
      ok: false,
      outcome: "waiting",
      runDir: prepared.run.workspaceDir,
      runId: prepared.run.runId,
    };
  }

  const allTerminal = dag.nodes.every((node) => {
    const state = hydrated.states.get(node.id);
    return state !== undefined && terminalState(state);
  });

  if (allTerminal) {
    const unhandledFailure = scheduleHasUnhandledFailure(dag, hydrated.states);
    await writeTerminalRunStatus(
      prepared.store,
      prepared.run.runId,
      unhandledFailure ? "failed" : "succeeded",
    );
    return {
      ok: !unhandledFailure,
      outcome: unhandledFailure ? "failed" : "succeeded",
      runDir: prepared.run.workspaceDir,
      runId: prepared.run.runId,
      ...(unhandledFailure
        ? { reason: hydrated.firstFailureReason ?? "pipeline incomplete" }
        : {}),
    };
  }

  return runPipelineDag(options);
}

export type RunPipelineDagOptions = {
  prepared: SchedulerPreparedPipeline;
  maxActiveStagesPerRun: number;
  resumeFromStageId?: string;
  initialPrior?: StageEnvelope | null;
  /** @deprecated Linear pipelines only — skips stages before this declaration index. */
  startAtStageIndex?: number;
  executionMode?: StageExecutionMode;
  stageProcessLauncher?: StageProcessLauncher;
  initialSchedule?: HydratedSchedule;
  retryContext?: RetryContext;
  mutationQueue?: RetryMutationQueue;
  onLoopTick?: () => void | Promise<void>;
  onRetryRootTerminal?: OnRetryRootTerminal;
  /**
   * In-process park for feedback-loop exhausted-limit decisions. When omitted,
   * the scheduler exits with outcome "waiting" and callers use
   * resolveFeedbackLoopDecision + resume separately (Phase 6 surfaces).
   */
  onFeedbackLoopWaiting?: (ctx: {
    loopId: string;
    sourceStageId: string;
    resolve: (
      decision: FeedbackLoopDecisionInput,
    ) => Promise<ResolveFeedbackLoopDecisionResult>;
  }) => Promise<void>;
  /** Live cancel flag — when set, launchStage/startStage stop. */
  schedulingHalt?: SchedulerHalt;
  functionRouteInvoker?: FunctionRouteInvoker;
};

export async function recoverFunctionRoute(options: {
  prepared: SchedulerPreparedPipeline;
  stageId: string;
  maxActiveStagesPerRun: number;
  executionMode?: StageExecutionMode;
  functionRouteInvoker?: FunctionRouteInvoker;
}): Promise<PipelineRunResult> {
  const { prepared, stageId } = options;
  const meta = await prepared.store.readRunMeta(prepared.run.runId);
  const dag = meta.pipeline_dag ?? buildPipelineDagSnapshotFromLoaded(prepared.loaded);
  const envelope = await prepared.store.readEnvelope(prepared.run.runId, stageId);
  const latest = await prepared.store.getLatestStageExecution(prepared.run.runId, stageId);
  const projectRoot = prepared.projectRoot ?? prepared.cwd;
  const decision = await commitFunctionRoute({
    store: prepared.store,
    dag,
    runId: prepared.run.runId,
    stageId,
    attempt: latest?.attempt,
    envelope,
    projectRoot,
    invoker: options.functionRouteInvoker,
    force: true,
    place: stageFunctionCallPlace({
      runWorkspaceDir: prepared.run.workspaceDir,
      stageId,
      attempt: latest?.attempt,
      checkoutRoot: prepared.checkoutRoot,
      cwd: projectRoot,
      synced: true,
    }),
  });
  if (decision === undefined || decision.status === "error") {
    return {
      ok: false,
      outcome: "failed",
      runDir: prepared.run.workspaceDir,
      runId: prepared.run.runId,
      reason: routingFailureText(stageId, decision),
    };
  }
  await runEffect(
    Effect.gen(function* () {
      const runStore = yield* RunStoreService;
      yield* runStore.updateRunStatus(prepared.run.runId, "running");
    }).pipe(Effect.provide(runStoreFromInstance(prepared.store))),
  );
  return runPipelineDag({
    prepared,
    maxActiveStagesPerRun: options.maxActiveStagesPerRun,
    executionMode: options.executionMode,
    resumeFromStageId: stageId,
    initialPrior: envelope,
    functionRouteInvoker: options.functionRouteInvoker,
  });
}

export type RetryRunOptions = {
  prepared: SchedulerPreparedPipeline;
  retryRoots: Map<string, number>;
  maxActiveStagesPerRun: number;
  executionMode?: StageExecutionMode;
  stageProcessLauncher?: StageProcessLauncher;
  mutationQueue?: RetryMutationQueue;
  onLoopTick?: () => void | Promise<void>;
  onRetryRootTerminal?: OnRetryRootTerminal;
  schedulingHalt?: SchedulerHalt;
};

export async function retryRun(
  options: RetryRunOptions,
): Promise<PipelineRunResult> {
  const { prepared, retryRoots } = options;
  const hydrated = await hydrateScheduleForRetryRoots(
    prepared.store,
    prepared.run.runId,
    buildPipelineDagSnapshotFromLoaded(prepared.loaded),
    [...retryRoots.keys()],
  );
  return runPipelineDag({
    prepared: options.prepared,
    maxActiveStagesPerRun: options.maxActiveStagesPerRun,
    executionMode: options.executionMode,
    stageProcessLauncher: options.stageProcessLauncher,
    initialSchedule: hydrated,
    retryContext: { retryRoots },
    mutationQueue: options.mutationQueue,
    onLoopTick: options.onLoopTick,
    onRetryRootTerminal: options.onRetryRootTerminal,
    schedulingHalt: options.schedulingHalt,
  });
}

function applyForkChoiceToSchedule(
  dag: ResolvedPipelineDag,
  forkStageId: string,
  chosen: Set<string>,
  states: Map<string, StageScheduleState>,
  options?: {
    onSkip?: (childId: string) => void;
    protectedIds?: ReadonlySet<string>;
  },
): void {
  const skipPending = (stageId: string) => {
    if (states.get(stageId) === "pending") {
      states.set(stageId, "skipped");
      options?.onSkip?.(stageId);
    }
  };

  for (const childId of dag.childrenOf[forkStageId] ?? []) {
    if (options?.protectedIds?.has(childId)) continue;
    if (!chosen.has(childId)) {
      skipPending(childId);
      skipRejectedNeedDependents(dag, childId, states, "skipped", skipPending);
    }
  }
}

export function applyForkSkipsFromEnvelopes(
  dag: ResolvedPipelineDag,
  states: Map<string, StageScheduleState>,
  completedEnvelopes: Map<string, StageEnvelope>,
): void {
  for (const node of dag.nodes) {
    if (!node.fork) continue;
    const envelope = completedEnvelopes.get(node.id);
    if (!envelope) continue;
    const chosen = normalizeForkChoice(envelope.fork_choice, "stored");
    applyForkChoiceToSchedule(dag, node.id, chosen, states);
  }
}

async function applyEagerRouteIfSkipsFromEnvelopes(
  dag: ResolvedPipelineDag,
  states: Map<string, StageScheduleState>,
  completedEnvelopes: Map<string, StageEnvelope>,
  persistSkip: (id: string) => Promise<void>,
): Promise<string | undefined> {
  for (const [parentId, envelope] of completedEnvelopes) {
    if (states.get(parentId) !== "succeeded") continue;
    for (const childId of dag.childrenOf[parentId] ?? []) {
      const child = dag.nodes.find((n) => n.id === childId);
      if (!child) continue;
      const result = classifyInboundAfterSuccess(
        child,
        parentId,
        envelope.payload,
      );
      if (result === "missing_field") {
        return parentId;
      }
      if (isEagerSingleParentIfSkip(child, parentId, envelope.payload)) {
        await persistSkip(childId);
      }
    }
  }
  return undefined;
}

export function applyRetryRootDelta(
  dag: ResolvedPipelineDag,
  states: Map<string, StageScheduleState>,
  completedEnvelopes: Map<string, StageEnvelope>,
  retryRoots: Map<string, number>,
  stageId: string,
  attempt: number,
  clearSchedulingHalt?: () => void,
  alreadyLaunchedIds?: ReadonlySet<string>,
): void {
  retryRoots.set(stageId, attempt);
  const downstream = cloneRetryDownstream(dag, [stageId]);
  const resetIds = new Set<string>([stageId, ...downstream]);
  for (const id of sequentialLaterCloneIds(dag, stageId, completedEnvelopes)) {
    resetIds.add(id);
  }

  for (const id of resetIds) {
    const state = states.get(id);
    if (state === "active") {
      completedEnvelopes.delete(id);
      continue;
    }
    if (
      id === stageId &&
      state === "succeeded" &&
      alreadyLaunchedIds?.has(id)
    ) {
      completedEnvelopes.delete(id);
      continue;
    }
    states.set(id, "pending");
    completedEnvelopes.delete(id);
  }
  clearSchedulingHalt?.();
}

export function hasWorkOutsideBranch(
  dag: ResolvedPipelineDag,
  branchRootId: string,
  states: Map<string, StageScheduleState>,
  ctx?: HasWorkOutsideBranchContext,
): boolean {
  const branchIds = new Set([
    branchRootId,
    ...cloneRetryDownstream(dag, [branchRootId]),
  ]);
  for (const node of dag.nodes) {
    if (branchIds.has(node.id)) continue;
    const state = states.get(node.id);
    if (state === "pending" || state === "active" || state === "waiting") {
      return true;
    }
  }
  if (ctx?.pendingDeltaStageIds !== undefined) {
    for (const stageId of ctx.pendingDeltaStageIds) {
      if (!branchIds.has(stageId)) {
        return true;
      }
    }
  }
  if (ctx?.retryRoots !== undefined) {
    for (const [rootId] of ctx.retryRoots) {
      if (branchIds.has(rootId)) continue;
      const state = states.get(rootId);
      if (state === "pending" || state === "active" || state === "waiting") {
        return true;
      }
      if (state === "failed") {
        return true;
      }
    }
  }
  return false;
}

function terminalState(status: StageScheduleState): boolean {
  return status === "succeeded" || status === "failed" || status === "skipped";
}

function scheduleHasUnhandledFailure(
  dag: ResolvedPipelineDag,
  states: Map<string, StageScheduleState>,
): boolean {
  for (const [stageId, state] of states) {
    if (state !== "failed") continue;
    if (failureIsAccepted(dag, stageId, states)) continue;
    return true;
  }
  return false;
}

function sortRunnableIds(
  dag: ResolvedPipelineDag,
  ids: string[],
): string[] {
  const indexById = new Map(
    dag.nodes.map((node) => [node.id, node.stageIndex]),
  );
  return ids.slice().sort(
    (a, b) => (indexById.get(a) ?? 0) - (indexById.get(b) ?? 0),
  );
}

function isRunnable(
  dag: ResolvedPipelineDag,
  stageId: string,
  states: Map<string, StageScheduleState>,
  schedulingHalted: boolean,
  completedEnvelopes: Map<string, StageEnvelope>,
  feedback?: ReplayScheduleHandle,
  functionSelections?: FunctionRouteSelections,
): boolean {
  if (schedulingHalted) return false;
  if (feedback !== undefined && isHeld(feedback, stageId)) return false;
  const state = states.get(stageId);
  if (state !== "pending") return false;
  if (!joinAllowsRun(dag, stageId, states, completedEnvelopes, functionSelections)) return false;
  return cloneScheduleAllowsRun(dag, stageId, states, completedEnvelopes);
}

export function hydratedScheduleHasRunnableWork(
  hydrated: HydratedSchedule,
): boolean {
  if (hydrated.schedulingHalted) return false;
  const dag = hydrated.dag;
  if (dag === undefined) return false;
  for (const node of dag.nodes) {
    if (
      isRunnable(
        dag,
        node.id,
        hydrated.states,
        hydrated.schedulingHalted,
        hydrated.completedEnvelopes,
      )
    ) {
      return true;
    }
  }
  return false;
}

export async function runPipelineDag(
  options: RunPipelineDagOptions,
): Promise<PipelineRunResult> {
  const { prepared, maxActiveStagesPerRun } = options;
  const executionMode = options.executionMode ?? "process";
  const {
    agent,
    task,
    loaded,
    run,
    store,
    checkoutRoot,
    hitl,
    cwd,
    projectRoot,
  } = prepared;
  const factoryCwd = projectRoot ?? cwd ?? process.cwd();
  const browserOf = (): StageBrowserSupport => (prepared.browser ??= defaultStageBrowserSupport(storedBrowserOwners(store)));
  const fallbackDag = buildPipelineDagSnapshotFromLoaded(loaded);
  let {
    states,
    completedEnvelopes,
    schedulingHalted,
    firstFailureReason,
    dag: hydratedDag,
  } =
    options.initialSchedule ??
    (await hydrateScheduleFromStore(store, run.runId, fallbackDag, executionMode));
  let dag: RunPipelineDagSnapshot = hydratedDag ?? fallbackDag;
  const functionSelections: Map<string, readonly string[]> = new Map();
  const runMeta = await store.readRunMeta(run.runId);
  if (hydratedDag === undefined) {
    dag = runMeta.pipeline_dag ?? fallbackDag;
  }
  const stageBinding = stageBindingEnvFromRun({
    meta: runMeta,
    task,
    runWorkspaceDir: run.workspaceDir,
    hostEnv: process.env,
  });
  const stageById = buildStageConfigById(loaded);
  const runUsesBrowser = [...stageById.values()].some((s) => s.browser !== undefined);

  const retryContext = options.retryContext;
  const feedbackSchedule = createReplaySchedule();
  await hydrateFromStore(feedbackSchedule, store, run.runId, dag);
  if (
    retryContext !== undefined &&
    activeReplayId(feedbackSchedule) !== undefined
  ) {
    const routeIds = new Set(
      feedbackSchedule.feedback.contextsByStageId.keys(),
    );
    const cascade = cloneRetryDownstream(dag, [
      ...retryContext.retryRoots.keys(),
    ]);
    const overrides = new Map<string, number>();
    for (const [stageId, attempt] of retryContext.retryRoots) {
      if (routeIds.has(stageId)) overrides.set(stageId, attempt);
    }
    for (const stageId of cascade) {
      if (!routeIds.has(stageId)) continue;
      if (overrides.has(stageId)) continue;
      const exec = await store.createStageExecution(run.runId, stageId);
      overrides.set(stageId, exec.attempt);
    }
    await rebindRouteAttempts(
      feedbackSchedule,
      store,
      run.runId,
      overrides,
    );
  }

  const resolveLaunchAttempt = async (stageId: string): Promise<number> => {
    const feedbackAttempt = launchAttemptFor(feedbackSchedule, stageId);
    if (feedbackAttempt !== undefined) {
      return feedbackAttempt;
    }
    if (retryContext) {
      const preCreatedAttempt = retryContext.retryRoots.get(stageId);
      if (preCreatedAttempt !== undefined) {
        return preCreatedAttempt;
      }
      const execution = await store.createStageExecution(run.runId, stageId);
      return execution.attempt;
    }
    const latest = await store.getLatestStageExecution(run.runId, stageId);
    if (latest !== null) return latest.attempt;
    return (await store.createStageExecution(run.runId, stageId)).attempt;
  };

  if (options.resumeFromStageId !== undefined) {
    const resumedId = options.resumeFromStageId;
    states.set(resumedId, "succeeded");
    if (options.initialPrior !== undefined && options.initialPrior !== null) {
      completedEnvelopes.set(resumedId, options.initialPrior);
    } else if (!completedEnvelopes.has(resumedId)) {
      try {
        const envelope = await store.readEnvelope(run.runId, resumedId);
        completedEnvelopes.set(resumedId, envelope);
      } catch {
        // prior resolution will fail for downstream if envelope missing
      }
    }
  }

  if (options.startAtStageIndex !== undefined) {
    const startAt = options.startAtStageIndex;
    for (const node of dag.nodes) {
      if (node.stageIndex < startAt) {
        states.set(node.id, "succeeded");
        if (!completedEnvelopes.has(node.id)) {
          try {
            const envelope = await store.readEnvelope(run.runId, node.id);
            completedEnvelopes.set(node.id, envelope);
          } catch {
            // linear shim: upstream envelopes expected on disk
          }
        }
      }
    }
  }

  applyForkSkipsFromEnvelopes(dag, states, completedEnvelopes);

  let activeCount = 0;
  const inFlight = new Set<Promise<void>>();
  const launchedIds = new Set<string>();

  const notifyRetryRootTerminal = (
    stageId: string,
    outcome: RetryRootTerminalOutcome,
  ) => {
    if (retryContext === undefined) return;
    const attempt = retryContext.retryRoots.get(stageId);
    if (attempt === undefined) return;
    options.onRetryRootTerminal?.(stageId, attempt, outcome);
  };

  const persistSkipRejected = async (
    parentId: string,
    observed: NeedTerminalState,
  ) => {
    const ids: string[] = [];
    skipRejectedNeedDependents(dag, parentId, states, observed, (id) => {
      if (states.get(id) !== "pending") return;
      states.set(id, "skipped");
      ids.push(id);
    });
    for (const id of ids) {
      notifyRetryRootTerminal(id, "skipped");
      await store.appendStageEvent(run.runId, id, { event: "skipped" });
    }
  };

  const persistSkipPending = async (id: string) => {
    if (states.get(id) !== "pending") return;
    states.set(id, "skipped");
    notifyRetryRootTerminal(id, "skipped");
    await store.appendStageEvent(run.runId, id, { event: "skipped" });
    await persistSkipRejected(id, "skipped");
  };

  /**
   * Finalizes multi-parent (implicit-AND) join nodes that are permanently
   * stuck in `pending`: every predecessor edge has reached a terminal state,
   * but `joinAllowsRun` still can't be satisfied, and terminal
   * states never change back. `shouldSkipForObservedNeed` deliberately
   * refuses to decide these nodes from a single resolving parent (see its
   * comment in cloneSchedule.ts), so this is the only place their fate gets
   * sealed -- once we're sure every sibling has actually settled. Runs once
   * per scheduler tick; loops until a pass finds nothing new, so a chain of
   * stalled joins settles within a single tick rather than one per ~25ms
   * poll.
   */
  const applyStalledJoinSkips = async (): Promise<void> => {
    for (;;) {
      const ids = pickStalledJoinSkips(dag, states, completedEnvelopes, functionSelections);
      if (ids.length === 0) return;
      for (const id of ids) {
        await persistSkipPending(id);
      }
    }
  };

  for (const [stageId, state] of states) {
    if (state !== "failed") continue;
    for (const id of cloneFailFastSkipIds(dag, stageId, completedEnvelopes)) {
      await persistSkipPending(id);
    }
  }

  const missingRouteIfParent = await applyEagerRouteIfSkipsFromEnvelopes(
    dag,
    states,
    completedEnvelopes,
    persistSkipPending,
  );
  if (missingRouteIfParent !== undefined) {
    schedulingHalted = true;
    if (firstFailureReason === undefined) {
      firstFailureReason = `stage "${missingRouteIfParent}": route if field missing from payload`;
    }
  }

  const markSkippedPending = () => {
    for (const node of dag.nodes) {
      if (states.get(node.id) === "pending") {
        states.set(node.id, "skipped");
        notifyRetryRootTerminal(node.id, "skipped");
      }
    }
  };

  const markBranchDownstreamSkipped = (stageId: string) => {
    for (const id of cloneRetryDownstream(dag, [stageId])) {
      if (states.get(id) === "pending") {
        states.set(id, "skipped");
        notifyRetryRootTerminal(id, "skipped");
      }
    }
  };

  const outsideWorkContext = (): HasWorkOutsideBranchContext => ({
    retryRoots: retryContext?.retryRoots,
    pendingDeltaStageIds: options.mutationQueue?.pendingStageIds(),
  });

  const drainRetryMutations = () => {
    if (options.mutationQueue === undefined || retryContext === undefined) {
      return;
    }
    options.mutationQueue.drainPending((stageId, attempt) => {
      applyRetryRootDelta(
        dag,
        states,
        completedEnvelopes,
        retryContext.retryRoots,
        stageId,
        attempt,
        () => {
          schedulingHalted = false;
        },
        launchedIds,
      );
    });
  };

  const recordCloneFailureEnvelope = async (
    stageId: string,
    reason: string,
    envelope?: StageEnvelope,
  ) => {
    if (!isCloneInstance(dag, stageId)) {
      if (envelope !== undefined) {
        completedEnvelopes.set(stageId, envelope);
      }
      return;
    }
    const failureEnvelope =
      envelope ??
      completedEnvelopes.get(stageId) ??
      synthesizedFailureEnvelope(reason);
    completedEnvelopes.set(stageId, failureEnvelope);
    if (envelope === undefined) {
      try {
        await store.writeEnvelope(run.runId, stageId, failureEnvelope);
      } catch {
      }
    }
  };

  /** Opens a new attempt of the stage and makes it runnable again. */
  const startNextAttempt = async (stageId: string): Promise<void> => {
    const nextAttempt = await store.createStageExecution(run.runId, stageId);
    if (retryContext !== undefined) {
      retryContext.retryRoots.set(stageId, nextAttempt.attempt);
    }
    if (activeReplayId(feedbackSchedule) !== undefined) {
      await rebindRouteAttempts(
        feedbackSchedule,
        store,
        run.runId,
        new Map([[stageId, nextAttempt.attempt]]),
      );
    }
    states.set(stageId, "pending");
    completedEnvelopes.delete(stageId);
  };

  const scheduleAutomaticRepair = async (
    stageId: string,
  ): Promise<boolean> => {
    const recovery = dag.nodes.find((node) => node.id === stageId)?.recovery;
    if (recovery?.mode !== "repair") return false;
    const latestAttempt = await store.getLatestStageExecution(run.runId, stageId);
    if (latestAttempt?.verification_outcome !== "failed") return false;
    const attempts = await store.countStageAttempts(run.runId, stageId);
    if (attempts >= recovery.max_attempts) return false;

    await startNextAttempt(stageId);
    return true;
  };

  /** A browser stage that fails saying the site blocked its browser: tell the browser host so later stages and runs use another one. */
  const noteBlockedBrowserStage = async (
    stage: { browser?: { profile?: string } },
    envelope: StageEnvelope | undefined,
  ): Promise<boolean> => {
    const profile = stage.browser?.profile;
    if (profile === undefined || envelope?.status !== "failure" || !isSiteBlockedReport(envelope.summary)) return false;
    const support = browserOf();
    const outcome = await support.host
      .noteSiteBlocked?.({
        scope: await runOwnerScope(support, { runId: run.runId }),
        profile,
        reason: "a stage reported that the site blocked this browser",
      })
      .catch(() => undefined);
    return outcome?.switched === true;
  };

  /** A human login stage passed its login check: remember, for the console, which sites the profile is logged in to and where. */
  const noteLoginCompleted = async (
    stage: { id: string; browser?: StageBrowserConfig },
    stageId: string,
  ): Promise<void> => {
    const name = stage.browser?.profile;
    if (name === undefined || !isHumanLoginStage(dag, stage.id, stage.browser)) return;
    const support = browserOf();
    const handle = await support.profiles
      .open({ scope: await runOwnerScope(support, { runId: run.runId }), name })
      .catch(() => undefined);
    if (handle === undefined) return;
    const handoff = await readStageHandoff({ runDir: run.workspaceDir, stageId }).catch(() => undefined);
    const now = new Date().toISOString();
    await recordProfileSession(handle, {
      sites: stageSites(stage.browser),
      login_at: now,
      verified_at: now,
      where: handoff?.ownBrowser === true ? "own_chrome" : "host_browser",
      ...(stage.browser?.check !== undefined ? { check: stage.browser.check } : {}),
      ...(stage.browser?.login_url !== undefined ? { login_url: stage.browser.login_url } : {}),
    }, profileMetaFor(browserOf()));
  };

  /** The browser host moved a blocked stage's profile to the operator's own browser: run the stage once more there. */
  const retryBlockedStage = async (stageId: string, switched: boolean): Promise<boolean> => {
    if (!switched) return false;
    if ((await store.countStageAttempts(run.runId, stageId)) >= BLOCKED_STAGE_MAX_ATTEMPTS) return false;
    await startNextAttempt(stageId);
    return true;
  };

  const onStageFailure = async (
    stageId: string,
    reason: string,
    envelope?: StageEnvelope,
  ) => {
    if (await scheduleAutomaticRepair(stageId)) return;
    if (activeReplayId(feedbackSchedule) !== undefined) {
      await onRouteStageFailed({
        store,
        runId: run.runId,
        schedule: feedbackSchedule,
        stageId,
      });
    }
    states.set(stageId, "failed");
    notifyRetryRootTerminal(stageId, "failed");
    await recordCloneFailureEnvelope(stageId, reason, envelope);
    const cloneFailureContinues = cloneFailureContinuesSchedule(
      dag,
      stageId,
      completedEnvelopes,
    );
    if (
      !cloneFailureContinues &&
      !retryContext &&
      !failureIsAccepted(dag, stageId, states) &&
      !schedulingHalted
    ) {
      schedulingHalted = true;
      firstFailureReason = reason;
    }
    await persistSkipRejected(stageId, "failed");
    if (cloneFailureContinues) {
      if (firstFailureReason === undefined) {
        firstFailureReason = reason;
      }
      for (const id of cloneFailFastSkipIds(
        dag,
        stageId,
        completedEnvelopes,
      )) {
        await persistSkipPending(id);
      }
      if (retryContext) {
        drainRetryMutations();
      }
      return;
    }
    if (retryContext) {
      const accepted = failureIsAccepted(dag, stageId, states);
      if (!accepted) {
        markBranchDownstreamSkipped(stageId);
      }
      drainRetryMutations();
      if (
        !accepted &&
        !hasWorkOutsideBranch(dag, stageId, states, outsideWorkContext())
      ) {
        schedulingHalted = true;
      }
      if (!accepted && firstFailureReason === undefined) {
        firstFailureReason = reason;
      }
      return;
    }
  };

  const acceptMint = async (stageId: string, envelope: StageEnvelope): Promise<boolean> => {
    const minted = mint(dag, stageId, envelope);
    if (minted.kind === "error") {
      await handlePostSuccessError(stageId, minted.reason);
      return false;
    }
    if (minted.kind === "minted") {
      dag = minted.dag;
      await store.updatePipelineDag(run.runId, dag);
      states.delete(minted.catalogChildId);
      for (const id of minted.instanceIds) {
        states.set(id, "pending");
      }
      const replayId = activeReplayId(feedbackSchedule);
      if (replayId !== undefined) {
        noteActiveCohort(feedbackSchedule, stageId, minted.instanceIds);
        await mintCohortForFanout({
          store,
          runId: run.runId,
          replayId,
          forkParent: stageId,
          cloneStageIds: minted.instanceIds,
        });
      }
    }
    return true;
  };

  const releaseFunctionSelection = async (
    stageId: string,
    envelope: StageEnvelope,
    nextStageIds: readonly string[],
  ): Promise<boolean> => {
    const selected = new Set(nextStageIds);
    const catalogId = cloneCatalogId(dag, stageId);
    const latest = await store.getLatestStageExecution(run.runId, stageId);
    const route = latest?.function_route;
    const expansion =
      route?.status === "selected" ? route.cloneExpansion : undefined;
    if (catalogId !== undefined && selected.has(catalogId) && expansion !== "done") {
      const existing = instancesOfDefinition(asDagSnapshot(dag), catalogId).filter(
        (id) => id !== catalogId,
      );
      if (existing.length === 0) {
        if (!(await acceptMint(stageId, envelope))) return false;
      }
    }
    const skippedIds: string[] = [];
    const skipPending = (id: string) => {
      if (states.get(id) !== "pending") return;
      states.set(id, "skipped");
      notifyRetryRootTerminal(id, "skipped");
      skippedIds.push(id);
    };
    for (const childId of dag.childrenOf[stageId] ?? []) {
      if (functionSelectionReleases(dag, childId, selected)) continue;
      skipPending(childId);
      skipRejectedNeedDependents(dag, childId, states, "skipped", skipPending);
    }
    for (const id of skippedIds) {
      await store.appendStageEvent(run.runId, id, { event: "skipped" });
    }
    if (
      latest != null &&
      route?.status === "selected" &&
      route.cloneExpansion !== "done" &&
      route.cloneExpansion !== "not_needed"
    ) {
      await store.updateStageExecution(run.runId, stageId, latest.attempt, {
        function_route: { ...route, cloneExpansion: "done" },
      });
    }
    return true;
  };

  const onStageSuccess = async (stageId: string, envelope: StageEnvelope) => {
    states.set(stageId, "succeeded");
    completedEnvelopes.set(stageId, envelope);
    notifyRetryRootTerminal(stageId, "succeeded");

    const node = dag.nodes.find((n) => n.id === stageId);
    if (node?.routeFunction === undefined) {
      if (!(await acceptMint(stageId, envelope))) return;
    }

    const feedbackAction = envelope.feedback_loop;
    if (feedbackAction?.action === "send_back") {
      const node = dag.nodes.find((n) => n.id === stageId);
      if (node === undefined || node.feedback_loop === undefined) {
        await handlePostSuccessError(
          stageId,
          `feedback_loop send_back from stage "${stageId}" without feedback_loop policy`,
        );
        return;
      }
      const latest = await store.getLatestStageExecution(run.runId, stageId);
      const sourceAttempt = latest?.attempt ?? 1;
      const applied = await applySendBack({
        store,
        runId: run.runId,
        sourceNode: node,
        sourceAttempt,
        envelope,
        schedule: feedbackSchedule,
        projection: {
          dag,
          states,
          completedEnvelopes,
        },
      });
      if (applied.kind === "rejected") {
        await handlePostSuccessError(stageId, applied.reason);
        return;
      }
      if (applied.kind === "waiting_for_human") {
        const waitAttempt = sourceAttempt;
        await store.appendStageEvent(
          run.runId,
          stageId,
          { event: "waiting_for_input" },
          { attempt: waitAttempt },
        );
        try {
          await store.updateStageExecution(run.runId, stageId, waitAttempt, {
            status: "waiting_for_input",
          });
        } catch {
          // execution row may be absent in unusual harnesses
        }
        states.set(stageId, "waiting");

        if (options.onFeedbackLoopWaiting !== undefined) {
          let decisionResult: ResolveFeedbackLoopDecisionResult | undefined;
          await options.onFeedbackLoopWaiting({
            loopId: applied.loop.loop_id,
            sourceStageId: stageId,
            resolve: async (decision) => {
              decisionResult = await resolveDecision({
                store,
                runId: run.runId,
                decision: decision.decision,
                loopId: applied.loop.loop_id,
                reason: decision.reason,
                schedule: feedbackSchedule,
                projection: {
                  dag,
                  states,
                  completedEnvelopes,
                },
                sourceNode: node,
              });
              return decisionResult;
            },
          });
          if (decisionResult === undefined) {
            return;
          }
          if (!decisionResult.ok) {
            await handlePostSuccessError(stageId, decisionResult.reason);
            return;
          }
          if (decisionResult.effect === "abandoned") {
            schedulingHalted = true;
            if (firstFailureReason === undefined) {
              firstFailureReason = decisionResult.reason;
            }
            return;
          }
          return;
        }
        return;
      }
      for (const id of applied.retiredSkippedStageIds) {
        await store.appendStageEvent(run.runId, id, { event: "skipped" });
      }
      return;
    }

    if (feedbackAction?.action === "continue") {
      await onContinued({
        store,
        runId: run.runId,
        sourceStageId: stageId,
        envelope,
        schedule: feedbackSchedule,
      });
    } else if (activeReplayId(feedbackSchedule) !== undefined) {
      await onRouteStageSucceeded({
        store,
        runId: run.runId,
        schedule: feedbackSchedule,
        stageId,
        envelope,
      });
    }

    if (node?.routeFunction !== undefined) {
      const latest = await store.getLatestStageExecution(run.runId, stageId);
      const decision = await commitFunctionRoute({
        store,
        dag,
        runId: run.runId,
        stageId,
        attempt: latest?.attempt,
        envelope,
        projectRoot: factoryCwd,
        invoker: options.functionRouteInvoker,
        place: stageFunctionCallPlace({
          runWorkspaceDir: run.workspaceDir,
          stageId,
          attempt: latest?.attempt,
          checkoutRoot,
          cwd: factoryCwd,
          synced: true,
        }),
      });
      if (decision === undefined || decision.status === "error") {
        schedulingHalted = true;
        if (firstFailureReason === undefined) {
          firstFailureReason = routingFailureText(stageId, decision);
        }
        return;
      }
      functionSelections.set(stageId, decision.nextStageIds);
      if (!(await releaseFunctionSelection(stageId, envelope, decision.nextStageIds))) return;
    }

    const protectedIds = protectedClonableChildIds(dag, stageId, envelope);
    if (node?.fork) {
      const chosen = normalizeForkChoice(envelope.fork_choice, "stored");
      const sourceId = activeSourceStageId(feedbackSchedule);
      if (
        activeReplayId(feedbackSchedule) !== undefined &&
        sourceId !== undefined &&
        !forkChoicePreservesReplaySource(dag, new Set(chosen), sourceId)
      ) {
        await handlePostSuccessError(
          stageId,
          `fork_choice during feedback replay must preserve a path to source "${sourceId}"`,
        );
        return;
      }
      const skippedIds: string[] = [];
      // applyForkChoiceToSchedule (and everything it calls, including
      // skipRejectedNeedDependents in cloneSchedule.ts) is fully synchronous
      // -- no `await` anywhere in that call chain. So by the time this call
      // returns, `states` already reflects every one of this stage's
      // unchosen children as terminal, atomically, before the persistence
      // loop below runs its first `await`. A downstream multi-parent join
      // (see pickStalledJoinSkips) that depends on several of these children
      // therefore always decides off fully-consistent in-memory state, even
      // though its own `stage_events` row can end up persisted *between*
      // two of these sequential appendStageEvent calls below (this loop) --
      // that interleaving is only a SQLite write-ordering artifact, not a
      // sign the join decided early.
      applyForkChoiceToSchedule(dag, stageId, chosen, states, {
        protectedIds,
        onSkip: (id) => {
          notifyRetryRootTerminal(id, "skipped");
          skippedIds.push(id);
        },
      });
      for (const id of skippedIds) {
        await store.appendStageEvent(run.runId, id, { event: "skipped" });
      }
    }

    const missingParent = await applyEagerRouteIfSkipsFromEnvelopes(
      dag,
      states,
      new Map([[stageId, envelope]]),
      persistSkipPending,
    );
    if (missingParent !== undefined) {
      schedulingHalted = true;
      if (firstFailureReason === undefined) {
        firstFailureReason = `stage "${missingParent}": route if field missing from payload`;
      }
      return;
    }

    await reopenRunnableSkippedStages(
      store,
      run.runId,
      dag,
      states,
      completedEnvelopes,
      functionSelections,
    );
  };

  const handlePostSuccessError = async (stageId: string, reason: string) => {
    if (states.get(stageId) === "succeeded") {
      completedEnvelopes.delete(stageId);
      await store.appendStageEvent(run.runId, stageId, {
        event: "failed",
        reason,
      });
    }
    await onStageFailure(stageId, reason);
  };

  const launchStage = async (stageId: string): Promise<void> => {
    const definitionId = definitionIdForInstance(dag, stageId);
    const stage = stageById.get(definitionId);
    if (!stage) {
      await onStageFailure(stageId, `stage config missing for "${stageId}"`);
      return;
    }

    const attempt = await resolveLaunchAttempt(stageId);
    if (stage.browser?.profile !== undefined) {
      const profile = stage.browser.profile;
      // A stage queued behind another run's lease must not hold one of this
      // run's active slots; it takes the slot back once it joins the lease.
      let slotReleased = false;
      let acquired: Awaited<ReturnType<typeof acquireStageProfile>>;
      try {
        acquired = await acquireStageProfile(
          browserOf(),
          {
            scope: await runOwnerScope(browserOf(), { runId: run.runId }),
            profile,
            owner: { runId: run.runId, stageId },
            isRunLive: createRunLiveness(store),
            halted: () => options.schedulingHalt?.halted === true,
            onWaiting: async (holder) => {
              if (!slotReleased) {
                slotReleased = true;
                activeCount -= 1;
              }
              await store.appendStageEvent(
                run.runId,
                stageId,
                {
                  event: "message",
                  role: "host",
                  text: profileWaitingMessage(profile, holder),
                },
                { attempt },
              );
            },
          },
        );
      } finally {
        if (slotReleased) activeCount += 1;
      }
      if (acquired === "halted") {
        states.set(stageId, "skipped");
        return;
      }
    }
    const attemptCtx = attemptContext(attempt);
    const prep = launchFor(feedbackSchedule, stageId);
    const feedbackLoopContext = prep?.feedbackLoopContext;
    const sessionMode = prep?.sessionMode;
    const priorAttempt = prep?.priorAttempt;
    const resumeToken =
      sessionMode === "feedback_resume" && priorAttempt !== undefined
        ? resumeSessionFilePath(run.workspaceDir, stageId, priorAttempt)
        : undefined;

    if (
      activeReplayId(feedbackSchedule) !== undefined &&
      feedbackLoopContext !== undefined
    ) {
      await onRouteStageRunning({
        store,
        runId: run.runId,
        schedule: feedbackSchedule,
        stageId,
      });
    }

    let grants;
    let attemptHome: string;
    let cleanupAttemptCredentials: () => void;
    try {
      const prep = await prepareResumeAttemptHome({
        workspaceDir: run.workspaceDir,
        stageId,
        attempt,
        secrets: stage.secrets,
        hostEnv: process.env,
        logContext: { run_id: run.runId, stage_id: stageId },
      });
      grants = prep.grants;
      attemptHome = prep.attemptHome;
      cleanupAttemptCredentials = prep.cleanup;
    } catch (err) {
      await onStageFailure(stageId, secretUnavailableMessage(err));
      return;
    }

    let browserEnv: Record<string, string> | undefined;
    try {
      browserEnv = await resolveStageBrowserEnv(
        browserOf(),
        {
          runId: run.runId,
          stageId,
          scope: await runOwnerScope(browserOf(), { runId: run.runId }),
          runDir: run.workspaceDir,
          browser: stage.browser,
          attempt,
          humanLogin: isHumanLoginStage(dag, definitionId, stage.browser),
        },
      );
    } catch (err) {
      cleanupAttemptCredentials();
      await onStageFailure(
        stageId,
        err instanceof Error ? err.message : String(err),
      );
      return;
    }

    const workerReason =
      options.stageProcessLauncher === undefined
        ? undefined
        : await workerFallbackReason(executionMode, {
            stage,
            pipelineAgent: loaded.pipeline.agent,
            projectRoot: factoryCwd,
          });
    if (workerReason !== undefined) {
      logger.info(
        "stage.inprocess.worker",
        `stage runs in a stage worker in inprocess mode: ${workerReason}`,
        { run_id: run.runId, stage_id: stageId, attempt },
      );
    }
    if (executionMode === "process" || workerReason !== undefined) {
      const launcher = options.stageProcessLauncher;
      if (!launcher) {
        cleanupAttemptCredentials();
        await onStageFailure(stageId, "stage process launcher is not configured");
        return;
      }
      let launchResult;
      try {
        launchResult = await launcher.launch({
          runId: run.runId,
          stageId,
          rootDir: factoryCwd,
          stage,
          factoryCwd,
          workspaceDir: run.workspaceDir,
          pipelineId: loaded.pipeline.id,
          attempt,
          env: stageBinding.env,
          bindingKind: stageBinding.kind,
          model: stage.model,
          grants,
          attemptHome,
          ...((): {
            routeFunction?: NonNullable<(typeof dag.nodes)[number]["routeFunction"]>;
            completion?: NonNullable<(typeof dag.nodes)[number]["completion"]>;
          } => {
            const node = dag.nodes.find((item) => item.id === definitionId);
            return {
              ...(node?.routeFunction !== undefined ? { routeFunction: node.routeFunction } : {}),
              ...(node?.completion !== undefined ? { completion: node.completion } : {}),
            };
          })(),
          ...(browserEnv !== undefined ? { browserEnv } : {}),
          ...(sessionMode !== undefined
            ? {
                mode:
                  sessionMode === "feedback_resume"
                    ? "feedback_resume"
                    : sessionMode === "new_session"
                      ? "new_session"
                      : "run",
              }
            : {}),
          ...(resumeToken !== undefined ? { sessionFilePath: resumeToken } : {}),
          ...(prepared.operatorCatalog !== undefined
            ? { operatorCatalog: prepared.operatorCatalog }
            : {}),
          ...(prepared.skipGates ? { skipGates: true } : {}),
        });
      } finally {
        cleanupAttemptCredentials();
      }      if (launchResult.type === "succeeded") {
        try {
          const envelope = await store.readEnvelope(run.runId, stageId);
          await onStageSuccess(stageId, envelope);
          await noteLoginCompleted(stage, stageId);
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err);
          await handlePostSuccessError(stageId, reason);
        }
        return;
      }
      if (launchResult.type === "waiting") {
        states.set(stageId, "waiting");
        return;
      }
      if (options.schedulingHalt?.hostShutdown) {
        states.set(stageId, "waiting");
        return;
      }
      // An operator abandon kills the worker; record why, not the signal it died from.
      const abandonedReason = options.schedulingHalt?.abandoned?.get(stageId);
      const failureReason = abandonedReason ?? launchResult.reason;
      const recorded = await store.listStageEvents(run.runId, stageId, attempt);
      if (!recorded.some((event) => event.event === "failed")) {
        await store.appendStageEvent(
          run.runId,
          stageId,
          { event: "failed", reason: failureReason },
          { attempt },
        );
      }
      if (abandonedReason === undefined) {
        const blocked = await noteBlockedBrowserStage(stage, await store.readEnvelope(run.runId, stageId).catch(() => undefined));
        if (await retryBlockedStage(stageId, blocked)) return;
      }
      await onStageFailure(stageId, failureReason);
      return;
    }

    const loopEnv =
      executionMode === "inprocess"
        ? buildInprocessStageEnv({
            hostEnv: process.env,
            grants,
            attemptHome,
            ...(browserEnv !== undefined ? { browserEnv } : {}),
            binding: stageBinding,
          })
        : undefined;
    for (const warning of loopEnv?.warnings ?? []) {
      logger.warn("stage.env.passthrough", warning, {
        run_id: run.runId,
        stage_id: stageId,
      });
    }
    const stageAborts = options.schedulingHalt
      ? (options.schedulingHalt.stageAborts ??= new Map())
      : undefined;
    const stageAbort = loopEnv !== undefined ? new AbortController() : undefined;
    if (stageAbort !== undefined) stageAborts?.set(stageId, stageAbort);

    const result = await runStage({
      agent,
      store,
      runId: run.runId,
      stage,
      stageId,
      task,
      dag,
      checkoutRoot,
      workspaceDir: run.workspaceDir,
      hitl,
      attemptCtx,
      factoryCwd,
      operatorCatalog: prepared.operatorCatalog,
      completedEnvelopes,
      skipGates: prepared.skipGates,
      ...(prepared.browser !== undefined ? { browser: prepared.browser } : {}),
      stageEnv: loopEnv?.env ?? {
        ...stageBinding.env,
        ...grants.env,
        ...browserEnv,
        HOME: attemptHome,
      },
      ...(loopEnv !== undefined ? { execEnv: loopEnv.env } : {}),
      ...(stageAbort !== undefined ? { abortSignal: stageAbort.signal } : {}),
      ...(sessionMode !== undefined ? { sessionMode } : {}),
      ...(feedbackLoopContext !== undefined ? { feedbackLoopContext } : {}),
      ...(resumeToken !== undefined ? { resumeToken } : {}),
      ...(options.functionRouteInvoker !== undefined
        ? { functionRouteInvoker: options.functionRouteInvoker }
        : {}),
      ...(prepared.artifacts ? { artifacts: prepared.artifacts } : {}),
      ...(prepared.channelHost ? { channelHost: prepared.channelHost } : {}),
    }).finally(() => {
      if (stageAbort !== undefined && stageAborts?.get(stageId) === stageAbort) {
        stageAborts.delete(stageId);
      }
    });
    cleanupAttemptCredentials();

    if (isRunStageWaiting(result)) {
      await onStageFailure(stageId, WAIT_WITHOUT_WORKER_DISPATCH);
      return;
    }

    if (!result.ok) {
      if (options.schedulingHalt?.hostShutdown) {
        states.set(stageId, "waiting");
        return;
      }
      if (await retryBlockedStage(stageId, await noteBlockedBrowserStage(stage, result.envelope))) return;
      await onStageFailure(
        stageId,
        options.schedulingHalt?.abandoned?.get(stageId) ??
          result.reason ??
          "stage failed",
        result.envelope,
      );
      return;
    }
    if (result.envelope) {
      try {
        await onStageSuccess(stageId, result.envelope);
        await noteLoginCompleted(stage, stageId);
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        await handlePostSuccessError(stageId, reason);
      }
    } else {
      states.set(stageId, "succeeded");
      notifyRetryRootTerminal(stageId, "succeeded");
    }
  };

  const startStage = (stageId: string) => {
    if (states.get(stageId) !== "pending") return;
    states.set(stageId, "active");
    launchedIds.add(stageId);
    activeCount += 1;
    const taskPromise = launchStage(stageId)
      .then(async () => {
        const state = states.get(stageId);
        if (runUsesBrowser && (state === "succeeded" || state === "failed")) {
          await teardownStageBrowser(
            browserOf(),
            {
              runId: run.runId,
              runDir: run.workspaceDir,
              stageId,
              events: () => store.listStageEvents(run.runId, stageId),
            },
          ).catch(() => undefined);
        }
      })
      .finally(() => {
        activeCount -= 1;
        inFlight.delete(taskPromise);
      });
    inFlight.add(taskPromise);
  };

  const pickRunnable = (): string[] => {
    const ids: string[] = [];
    for (const node of dag.nodes) {
      if (
        isRunnable(
          dag,
          node.id,
          states,
          schedulingHalted,
          completedEnvelopes,
          feedbackSchedule,
          functionSelections,
        )
      ) {
        ids.push(node.id);
      }
    }
    return sortRunnableIds(dag, ids);
  };

  const allTerminal = (): boolean => {
    for (const node of dag.nodes) {
      const state = states.get(node.id);
      if (state === undefined || !terminalState(state)) {
        return false;
      }
    }
    return true;
  };

  const replayFunctionRoutes = async () => {
    const stored = await loadFunctionRouteSelections(store, run.runId, dag);
    for (const [id, ids] of stored) functionSelections.set(id, ids);
    for (const node of dag.nodes) {
      if (node.routeFunction === undefined) continue;
      if (states.get(node.id) !== "succeeded") continue;
      const envelope = completedEnvelopes.get(node.id);
      if (envelope === undefined || envelope.status !== "success") continue;
      if (envelope.feedback_loop?.action === "send_back") continue;
      const latest = await store.getLatestStageExecution(run.runId, node.id);
      const decision = await commitFunctionRoute({
        store,
        dag,
        runId: run.runId,
        stageId: node.id,
        attempt: latest?.attempt,
        envelope,
        projectRoot: factoryCwd,
        invoker: options.functionRouteInvoker,
        place: stageFunctionCallPlace({
          runWorkspaceDir: run.workspaceDir,
          stageId: node.id,
          attempt: latest?.attempt,
          checkoutRoot,
          cwd: factoryCwd,
          synced: true,
        }),
      });
      if (decision === undefined || decision.status === "error") {
        schedulingHalted = true;
        if (firstFailureReason === undefined) {
          firstFailureReason = routingFailureText(node.id, decision);
        }
        return;
      }
      functionSelections.set(node.id, decision.nextStageIds);
      if (!(await releaseFunctionSelection(node.id, envelope, decision.nextStageIds))) return;
    }
  };
  await replayFunctionRoutes();

  while (!allTerminal()) {
    if (options.schedulingHalt?.halted) {
      schedulingHalted = true;
    }
    drainRetryMutations();
    await applyStalledJoinSkips();
    if (options.onLoopTick !== undefined) {
      await options.onLoopTick();
    }
    if (options.schedulingHalt?.halted) {
      schedulingHalted = true;
    }
    if (!schedulingHalted) {
      const runnable = pickRunnable();
      for (const stageId of runnable) {
        if (activeCount >= maxActiveStagesPerRun) break;
        startStage(stageId);
      }
    }

    if (inFlight.size === 0) {
      if (schedulingHalted) {
        markSkippedPending();
        break;
      }
      const runnable = pickRunnable();
      if (runnable.length === 0) {
        const hasWaiting = [...states.values()].some((s) => s === "waiting");
        if (hasWaiting) {
          break;
        }
        break;
      }
      continue;
    }

    await Promise.race([
      ...inFlight,
      new Promise<void>((resolve) => setTimeout(resolve, 25)),
    ]);
  }

  if (inFlight.size > 0) {
    await Promise.all(inFlight);
  }

  const hasWaiting = [...states.values()].some((s) => s === "waiting");
  if (
    runUsesBrowser &&
    !(hasWaiting && !schedulingHalted) &&
    !options.schedulingHalt?.hostShutdown
  ) {
    await teardownRunBrowsers(
      browserOf(),
      {
        runId: run.runId,
        runDir: run.workspaceDir,
        events: (stageId) => store.listStageEvents(run.runId, stageId),
      },
    );
  }
  if (hasWaiting && !schedulingHalted) {
    return {
      ok: false,
      outcome: "waiting",
      runDir: run.workspaceDir,
      runId: run.runId,
    };
  }

  if (schedulingHalted) {
    markSkippedPending();
    if (retryContext === undefined) {
      if (options.schedulingHalt?.hostShutdown) {
        await syncRunStatusFromStages(store, run.runId);
      } else {
        await writeTerminalRunStatus(store, run.runId, "failed");
      }
    }
    return {
      ok: false,
      outcome: options.schedulingHalt?.hostShutdown ? "waiting" : "failed",
      runDir: run.workspaceDir,
      runId: run.runId,
      reason: firstFailureReason,
    };
  }

  if (scheduleHasUnhandledFailure(dag, states) || !allTerminal()) {
    if (retryContext === undefined) {
      await writeTerminalRunStatus(store, run.runId, "failed");
    }
    return {
      ok: false,
      outcome: "failed",
      runDir: run.workspaceDir,
      runId: run.runId,
      reason: firstFailureReason ?? "pipeline incomplete",
    };
  }

  await writeTerminalRunStatus(store, run.runId, "succeeded");
  return {
    ok: true,
    outcome: "succeeded",
    runDir: run.workspaceDir,
    runId: run.runId,
  };
}
