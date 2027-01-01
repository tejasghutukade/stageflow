import type { OperatorActor } from "../types/operatorActor.js";
import { stopActor } from "./workGate.js";
import { sleepWithSignal } from "../effect/time.js";
import { isPathWithin, realpathOfNearest } from "../agents/projectRoot.js";
import type { OwnerRoots } from "../agents/ownerRoots.js";
import { findCatalogRoot, resolveCatalogRoots } from "../config/resolveCatalogRoots.js";
import { catalogPolicy, checkoutPermit } from "../config/catalogPolicy.js";
import { ownRunIds } from "../owner/ownRunIds.js";
import { isCapabilityDisabledByHost } from "../server/hostCapabilities.js";
import { getRequestOwner, runInHost, runWithOwner } from "../owner/context.js";
import type { MemoryStorePort } from "../memory/store.js";
import { randomUUID } from "node:crypto";
import { hostWorkRefusal } from "./hostWorkGate.js";
import { decideAdmission, type BusyCode } from "./admission.js";
import { LocalRunQueue } from "./localRunQueue.js";
import type { ClaimedEntry, QueueEntry, ReleaseOutcome, RunQueue } from "./runQueue.js";
import { QueuedDoneRegistry } from "./queuedDone.js";
import { RetryStartGate } from "./retryStartGate.js";
import { WorkGate } from "./workGate.js";
import { drainActiveStages as drainStageProcesses } from "./stageDrain.js";
import {
  dropEngineShadowAction,
  engineShadowEnabled,
  finishEngineShadow,
  interruptEngineShadows,
  noteEngineShadowAction,
  noteEngineShadowResume,
  observeRunStore,
} from "./engineShadow.js";
import { constants, existsSync } from "node:fs";
import { RunSubmissionExistsError, type RunSubmission, type RunSubmissionRecord } from "../runstore/submission.js";
import { access, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { Cause, Effect, Exit } from "effect";
import { runEffect } from "../effect/runEffect.js";
import { RunStoreService, runStoreFromInstance } from "../runstore/runStoreEffect.js";
import type { StagePort, OpaqueAnswer } from "../agent/port.js";
import { findProjectRoot } from "../project/findProjectRoot.js";
import { globalStageflowHome, hostPathForDisplay } from "../project/globalHome.js";
import type { InlinePipelineDefinition, LoadedPipeline } from "../types/pipeline.js";
import { normalizeCatalogPath, normalizeProjectRoot } from "../runstore/normalizeCatalogPath.js";
import {
  durableRootDiskBreakdown,
  readFilesystemSize,
  refreshRunDiskUsage,
  resolveMinFreeDiskFloor,
  type DiskBreakdown,
  type FreeSpaceReader,
} from "../runstore/diskUsage.js";
import { newRunId } from "../runstore/paths.js";
import { loadRunContext } from "./resumeReconstruct.js";
import { NextEngineHost, type NextEngineRunContext } from "./nextEngineHost.js";
import { hostArtifactStore, runEventStoreFromStore } from "../runstore/createStore.js";
import type { RunEventStore } from "../engine/eventStore.js";
import type { FunctionRouteInvoker } from "./functionRoute.js";
import {
  followsLatest,
  pinRunRevision,
  resolvePipelineRevision,
  type RevisionRef,
  type StoredPipelineRevision,
} from "./pinCatalogRevision.js";
import { RunRevisionMissingError } from "./runRevision.js";
import { reconstructTimedOutAndContinue } from "./resumeTimedOut.js";
import { loadTaskFromYamlOutcome } from "../config/loadTask.js";
import {
  buildValidationResult,
  loadPipelineValidated,
} from "../config/validateCatalog.js";
import {
  deriveStatusFromStages,
  findUnhandledFailedStage,
  stageStatusFromEvents,
  type RunMeta,
  type RunOrigin,
  type RunStore,
  type RunPipelineDagSnapshot,
} from "../runstore/port.js";
import { buildPipelineDagSnapshotFromLoaded } from "../runstore/pipelineDagSnapshot.js";
import type { StageEnvelope } from "../types/envelope.js";
import type { TaskFile } from "../types/task.js";
import {
  InlinePipelineTooLargeError,
  PipelinePreflightError,
  PipelineValidationError,
  QueuedRunActivationAborted,
  runStartPreflight,
  startPipeline,
  type PipelineRunResult,
} from "./pipelineRunner.js";
import {
  INLINE_PIPELINE_TOO_LARGE,
  pipelineBodyBytes,
  pipelinePersistenceForStart,
} from "./startPayload.js";
import {
  loadRunSkillsPayloadForRerun,
  materializeRunSkills,
  validateSkillsPayload,
  type SkillsPayload,
} from "./runSkills.js";
import {
  hydrateScheduleFromStore,
  hydratedScheduleHasRunnableWork,
  resumeRun,
  retryRun,
  runPipelineDag,
  writeTerminalRunStatus,
} from "./pipelineScheduler.js";
import {
  resolveFeedbackLoopDecision,
  type FeedbackLoopDecisionKind,
} from "./feedbackLoopDecision.js";
import {
  RunRetryCoordinator,
  readRetryRootWaitTimeoutMs,
  type RetryStageResult,
  type RetryTrackingPort,
} from "./runRetryCoordinator.js";
import {
  readMaxActiveStageProcesses,
  readMaxActiveStagesPerRun,
  readStageExecutionMode,
  type StageExecutionMode,
} from "./stageConcurrency.js";
import type { StageBrowserSupport } from "../browser/browserHost.js";
import { runOwnerScope } from "../browser/ownerScope.js";
import { storedBrowserOwners } from "./browserOwners.js";
import { OwnerScopeError, ownerScope, type OwnerScope } from "../owner/ownerScope.js";
import { isHumanLoginStage } from "../browser/humanLogin.js";
import {
  defaultStageBrowserSupport,
  resolveStageBrowserEnv,
} from "../browser/stageBrowserEnv.js";
import {
  teardownRunBrowsers,
  teardownStageBrowser,
} from "../browser/browserTeardown.js";
import { createRunLiveness } from "../browser/runLiveness.js";
import {
  acquireStageProfile,
  stageProfileLock,
} from "../browser/stageProfileLock.js";
import { sweepOrphanBrowserSessions } from "../browser/browserSweep.js";
import { definitionIdForInstance } from "../runstore/stageInstanceId.js";
import { StageProcessLauncher } from "./stageProcessLauncher.js";
import { stageRunsInWorker } from "./inprocessStage.js";
import type { ArtifactHostServices } from "../artifacts/bindingQuery.js";
import type { ChannelHost } from "../channels/host.js";
import type { EmailHost } from "../email/host.js";
import {
  prepareResumeAttemptHome,
  secretUnavailableMessage,
} from "./resumeAttemptPrep.js";
import { logger as rootLogger } from "../logging/logger.js";
import {
  registerNamedSecrets,
  REDACTION_SECRETS_FILENAME,
} from "../logging/namedSecrets.js";
import { shouldRegisterValue } from "../logging/redact.js";
import {
  bindingFromFields,
  buildInitialRunManifest,
  collectDeclaredSecretValues,
  finaliseStoredRunManifest,
} from "../runstore/runManifest.js";
import { getRequestAuth } from "../server/requestAuthContext.js";
import { STAGE_ENV_PASSTHROUGH } from "./stageEnvironment.js";
import { proxyHealthFields } from "../net/proxy.js";
import { getContainerLimits } from "./containerLimits.js";
import { stageflowCacheRoot } from "./stageCacheEnv.js";
import { assertClaudeNotRoot, ClaudeRootError } from "../preflight/claudeRoot.js";
import { asAgentBackendId } from "../agent/agentBackend.js";
import {
  INVALID_SLOT_COUNT_MESSAGE,
  parseSlotCount,
  readMaxConcurrentFromGlobal,
  writeMaxConcurrentToGlobal,
} from "./settingsFile.js";
import {
  ResumeGuard,
  StageHitlController,
  deliverOperatorAnswer,
  resumeInProgressReason,
  resumeTimedOutWait,
  waitKey,
  type DeliverAnswerResult,
  type HitlSeams,
} from "../hitl/index.js";
import {
  resolveAndValidateCheckout,
  resolveEffectiveGitIdentity,
  stageBindingEnvFromRun,
} from "./stageRoots.js";
import { reconstructAndContinue as resumeReconstructAndContinue } from "./resumeReconstruct.js";
import { attemptContext, resumeSessionFilePath } from "./stageAttemptContext.js";
import { checkTaskEntryInput, resolveStartTaskInput, type StartTaskInput } from "./taskInput.js";
import {
  markStageInterrupted,
  OPERATOR_CANCEL_REASON,
  syncRunStatusFromStages,
} from "./stageRecovery.js";
import { deleteRunEverywhere } from "./runDeletion.js";
import {
  runRetentionSweep,
  type RetentionSweepReport,
  type RunRetentionSweepOptions,
} from "./runRetentionSweep.js";
import type { A2aStorage } from "../a2a/storage.js";
import type { OperatorCatalog } from "./stageAttemptBootstrap.js";
import {
  blocksGenericRetry,
  manualRecoveryEligibility,
  readManualRecoveryState,
  type ManualRecoveryEligibility,
} from "./manualRecoveryState.js";
import { resolveWorkspaceBinding, type WorkspaceBinding } from "./workspaceBinding.js";
import {
  derivedBindingKindFromMeta,
  materializeWorkspaceBinding,
  StartLinkError,
  type StartFailureCode,
} from "./repositoryMaterialize.js";

export type { BusyCode };

export type { StartFailureCode } from "./repositoryMaterialize.js";

export type StartRunResult =
  | {
      ok: true;
      runId: string;
      done: Promise<PipelineRunResult>;
      queued?: boolean;
      queuePosition?: number;
      /** Present when queued because the caller hit its concurrency quota. */
      queuedCode?: "busy_caller_quota";
    }
  | {
      ok: false;
      reason: string;
      status?: number;
      code?: StartFailureCode | "task_not_found";
      activeCount?: number;
      maxConcurrent?: number;
      activeRunIds?: string[];
      scope?: "global" | "project" | "caller";
      project_root?: string;
      caller_id?: string;
      conflictingRunId?: string;
      conflictingCheckout?: string;
      freeBytes?: number;
      minFreeBytes?: number;
      stderr?: string;
      /** With `capability_disabled`: the switched-off capability. */
      capability?: string;
    };

export const PROJECT_ROOT_UNAVAILABLE_REASON = "project_root_unavailable";
export const INSUFFICIENT_DISK_CANCEL_REASON = "insufficient_disk";

export type CapacityHealth = {
  ok: true;
  activeRunIds: string[];
  activeCount: number;
  maxConcurrent: number;
  slotsAvailable: number;
  queuedCount: number;
  activeStageProcesses: number;
  maxActiveStageProcesses: number | null;
  disk?: DiskBreakdown;
  artifact_store?: { computed_at: string; stale: boolean };
  sandbox_origin?: string | null;
  sandbox_origins?: string[];
  stage_env_passthrough?: boolean;
  proxy?: Record<string, unknown>;
  container?: {
    max_old_space_size_mb: number;
    max_active_stage_processes: number;
    memory_limit_bytes: number | null;
    source: string;
  };
  cache?: { root: string };
};

export type StartRunOnceResult =
  | {
      ok: true;
      runId: string;
      /** False only for the caller whose submission durably created this run for the first time. */
      reused: boolean;
      /**
       * Present when this call observed the run being launched in this process — either it launched
       * the run itself, or it piggybacked on another in-flight call to the same submission key while
       * that launch was still starting. Absent when the submission was already durably committed by
       * an earlier, separate call: `reused: true` does not by itself imply `done` is absent, since a
       * piggybacked call is also `reused: true`. Callers that need completion regardless of which case
       * they hit must still fall back to polling run status by `runId`.
       */
      done?: Promise<PipelineRunResult>;
    }
  | Extract<StartRunResult, { ok: false }>;

function existingSubmissionResult(existing: RunSubmissionRecord, request: RunSubmission): StartRunOnceResult {
  if (existing.requestHash !== request.requestHash) {
    return { ok: false, status: 409, reason: "Submission key was already used for different input" };
  }
  return { ok: true, runId: existing.runId, reused: true };
}

export type { DeliverAnswerResult };

export type { RetryStageResult };

export type AbandonStageResult =
  | { ok: true; runId: string; stageId: string }
  | { ok: false; reason: string; status?: number };

export type CancelRunResult =
  | { ok: true; runId: string }
  | { ok: false; reason: string; status?: number };

export type DeleteRunChannel = "mcp" | "rest" | "cli";

export type DeleteRunResult =
  | { ok: true; runId: string }
  | { ok: false; reason: string; status?: number };

export type GcRunsChannel = "mcp" | "rest" | "cli" | "periodic";

export type GcRunsResult =
  | ({ ok: true } & RetentionSweepReport)
  | { ok: false; reason: string; status?: number };

export const FORCE_DELETE_CANCEL_REASON = "delete_run: force";

export type DecideFeedbackLoopResult =
  | {
      ok: true;
      effect: "extended" | "continued" | "abandoned";
      loopId: string;
    }
  | { ok: false; reason: string; status?: number };

export type StopManualRecoveryResult =
  | { ok: true; runId: string; stageId: string }
  | { ok: false; reason: string; status?: number };

type ActiveEntry = {
  checkoutKey?: string;
  durableCheckoutRoot?: string;
  projectRoot?: string;
  callerId?: string | null;
  generation: number;
  done?: Promise<unknown>;
};

/** `abandoned`: stages an operator abandoned, with the reason the scheduler records instead of the kill signal. */

const DEFAULT_MAX_CONCURRENT = 3;
const DEFAULT_MAX_QUEUED = 32;
const QUEUE_CLAIM_LEASE_MS = 10 * 60 * 1000;
const DEFAULT_MAX_AUTO_RESUMES = 3;
const STARTUP_RECONCILE_REASON = "orphaned_no_worker";
const AUTO_RESUME_CAPPED_REASON = "auto_resume_capped";
export const STAGEFLOW_AUTO_RESUME_INTERRUPTED =
  "STAGEFLOW_AUTO_RESUME_INTERRUPTED";
export const STAGEFLOW_MAX_AUTO_RESUMES = "STAGEFLOW_MAX_AUTO_RESUMES";
const OPERATOR_ABANDON_REASON =
  "process_interrupted: operator abandoned stage";
/** How long an abandon waits for the scheduler that owns the stage to record the failure. */
const ABANDON_RECORD_WAIT_MS = 5_000;
const log = rootLogger.child({ component: "runtime" });

function parseMaxConcurrent(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return DEFAULT_MAX_CONCURRENT;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n < 1 || String(n) !== raw.trim()) {
    throw new Error(
      `Invalid value for STAGEFLOW_MAX_CONCURRENT_RUNS: ${JSON.stringify(raw)}`,
    );
  }
  return n;
}

function parseMaxQueued(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return DEFAULT_MAX_QUEUED;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n < 0) return DEFAULT_MAX_QUEUED;
  return n;
}

export function isAutoResumeInterruptedEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const raw = env[STAGEFLOW_AUTO_RESUME_INTERRUPTED];
  if (raw === undefined || raw.trim() === "") return false;
  const normalized = raw.trim().toLowerCase();
  return normalized !== "0" && normalized !== "false";
}

export function parseMaxAutoResumes(
  env: NodeJS.ProcessEnv = process.env,
): number {
  const raw = env[STAGEFLOW_MAX_AUTO_RESUMES];
  if (raw === undefined || raw.trim() === "") return DEFAULT_MAX_AUTO_RESUMES;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n < 0) return DEFAULT_MAX_AUTO_RESUMES;
  return n;
}

type PendingQueuedStart = {
  taskYaml: string;
  pipeline: string | InlinePipelineDefinition;
  taskLabel: string;
  cwd: string;
  projectRoot: string;
  checkoutOverride?: string;
  skipGates?: boolean;
  ciIdentity?: {
    gitSha?: string;
    ciPrUrl?: string;
    ciJobUrl?: string;
  };
  taskPath?: string;
  submission?: RunSubmission;
  pinned?: { ref: string; resolvedSha: string };
  pathCheckoutRoot?: string;
  binding: WorkspaceBinding;
  checkoutKey?: string;
  callerId?: string | null;
  skills?: SkillsPayload;
};

async function toCheckoutLeaseKey(absPath: string): Promise<string> {
  try {
    return await realpath(absPath);
  } catch {
    const fallback = path.resolve(absPath);
    log.error(
      "checkout.realpath_failed",
      `invariant: checkout realpath failed for ${absPath}; using path.resolve fallback ${fallback}`,
      { abs_path: absPath, fallback },
    );
    return fallback;
  }
}

/**
 * Where a run of an owner other than the Host owner works: the root it names, when it sees it. With none named, the
 * listed root that holds its pipeline file; else the default the Host names for it, or the one root it owns.
 */
async function placeOwnerRun(
  store: RunStore,
  policy: OwnerRoots,
  owner: OwnerScope,
  bootCwd: string,
  wireRoot: string | undefined,
  pipelineFile: string | undefined,
): Promise<{ ok: true; root: string } | Extract<StartRunResult, { ok: false }>> {
  const roots = await resolveCatalogRoots({ store, owner, bootCwd });
  if (wireRoot !== undefined) {
    const listed = findCatalogRoot(roots, wireRoot);
    if (listed) return { ok: true, root: listed.path };
    return { ok: false, reason: "This project root is not one this owner can run from", status: 400, code: "project_root_not_owned" };
  }
  const own = roots.filter((root) => root.kind === "registered" && !root.read_only);
  const named = await policy.defaultRoot(owner).catch(() => undefined);
  const fallback = named ?? (own.length === 1 ? own[0]!.path : undefined);
  if (pipelineFile !== undefined) {
    const holds = (root: string) => {
      const file = path.resolve(root, pipelineFile);
      return existsSync(file) && isPathWithin(realpathOfNearest(root), realpathOfNearest(file));
    };
    if (path.isAbsolute(pipelineFile)) {
      // The most specific listed root around the file.
      const around = roots.filter((root) => holds(root.path)).sort((a, b) => b.path.length - a.path.length)[0];
      if (around) return { ok: true, root: around.path };
    } else {
      if (fallback !== undefined && holds(fallback)) return { ok: true, root: fallback };
      const holding = own.filter((root) => holds(root.path));
      if (holding.length === 1) return { ok: true, root: holding[0]!.path };
    }
  }
  if (fallback !== undefined) return { ok: true, root: fallback };
  return { ok: false, reason: "Name a project_root: this owner has no default project root on this Host", status: 400, code: "project_root_required" };
}

/** Why a run of an owner held to its roots cannot read one of `files` from `root`, when it cannot. */
function outsideRunRoot(root: string, files: Array<string | undefined>): Extract<StartRunResult, { ok: false }> | undefined {
  const inside = (file: string) => isPathWithin(realpathOfNearest(root), realpathOfNearest(path.resolve(root, file)));
  if (files.every((file) => file === undefined || inside(file))) return undefined;
  return { ok: false, reason: "The pipeline and task must be inside the project root", status: 400, code: "project_root_not_owned" };
}

/** Public `RunManager` methods that run stages for the calling owner and do not name it. */
const CALLER_WORK = [
  "rerun",
  "retryStage",
  "retryStageUntilStop",
  "resumeTimedOutStage",
  "recoverManualStage",
  "recoverManualStageUntilStop",
  "deliverAnswer",
  "decideFeedbackLoop",
] as const satisfies ReadonlyArray<keyof RunManager>;

export class RunManager {
  private readonly submissionsInFlight = new Map<string, { requestHash: string; result: Promise<StartRunOnceResult> }>();
  private readonly active = new Map<string, ActiveEntry>();
  private readonly workGate = new WorkGate({ hostRefusal: hostWorkRefusal });
  private readonly checkoutLeases = new Map<string, string>();
  private readonly provisionalIds = new Set<string>();
  private readonly runQueue: RunQueue;
  private readonly queuedIds = new Set<string>();
  private readonly queueHolderId = randomUUID();
  private readonly pendingQueuedStarts = new Map<string, PendingQueuedStart>();
  private readonly queuedDone = new QueuedDoneRegistry({
    runDir: (runId) => this.options.store.getWorkspaceDir(runId),
  });
  private admissionDrainInFlight = false;
  private readonly resumeGuard = new ResumeGuard();
  private readonly gateClosedListeners = new Set<
    (runId: string, stageId?: string) => void
  >();
  private readonly beforeBrowserTeardownListeners = new Set<
    (input: { runId: string; stageId?: string }) => Promise<void> | void
  >();
  private readonly retryInFlight = new Set<string>();
  private readonly retryStartGate = new RetryStartGate({
    isCoordinatorActive: (runId) => this.retryCoordinator.isActive(runId),
    raceTimeout: (promise) => this.raceRetryRootTimeout(promise),
  });
  private trackingGeneration = 0;
  private maxConcurrent: number;
  private readonly maxQueued: number;
  private readonly maxConcurrentPerProject: number | undefined;
  private readonly callerQuotas: ReadonlyMap<string, number>;
  private readonly maxActiveStagesPerRun: number;
  private readonly executionMode: StageExecutionMode;
  private readonly stageProcessLauncher: StageProcessLauncher | undefined;
  private ownedBrowser: StageBrowserSupport | undefined;
  private a2aStore: A2aStorage | undefined;
  private readonly hitl: StageHitlController;
  private readonly nextEngine = new NextEngineHost(
    (owner, runId) => this.asRunOwner(owner, () => this.loadNextEngineContext(owner, runId)),
    (store) => this.runEvents(store),
    (owner, turn) => this.asRunOwner(owner, turn),
  );
  private readonly attachedWaiting = new Set<string>();
  private readonly retryCoordinator = new RunRetryCoordinator();
  private readonly retryTracking: RetryTrackingPort = {
    ensureResumeTracked: async (owner, runId) => {
      const wasActive = this.active.has(runId);
      const tracked = await this.ensureResumeTracked(owner, runId);
      if (!tracked.ok) {
        return tracked;
      }
      return { ok: true, insertedForResume: !wasActive };
    },
    onOrchestrationStarted: (runId, promise) => {
      this.registerResumeUntrack(runId, promise);
      this.retryStartGate.notifyWaiters(runId);
    },
    rollbackStartTracking: async (owner, runId, state) => {
      if (state.insertedForResume) {
        this.removeActiveEntry(runId, false);
      }
      if (state.bumpedRunning) {
        try {
          await runEffect(
            Effect.gen(function* () {
              const runStore = yield* RunStoreService;
              yield* runStore.updateRunStatus(owner, runId, state.priorRunStatus);
            }).pipe(Effect.provide(runStoreFromInstance(this.options.store))),
          );
        } catch {
          // ignore secondary failures
        }
      }
    },
  };
  private readonly cwd: string;
  private readonly projectRoot: string;
  private readonly isGitProject: boolean;
  private publishedStoreHealthCache?: { home: string; at: number; computedAt: string; disk: import("../runstore/diskUsage.js").DiskBreakdown };

  constructor(
    private readonly options: {
      agent: StagePort;
      store: RunStore;
      cwd?: string;
      projectRoot?: string;
      isGitProject?: boolean;
      operatorCatalog?: OperatorCatalog;
      functionRouteInvoker?: FunctionRouteInvoker;
      engine?: "current" | "next";
      /** The next engine's event log. Default: the one the run store keeps beside its rows (SQLite). */
      runEvents?: RunEventStore;
      seams?: HitlSeams;
      maxConcurrent?: number;
      maxQueued?: number;
      maxConcurrentPerProject?: number;
      /** caller_id → max concurrent active runs for that caller. */
      callerQuotas?: Record<string, number>;
      runQueue?: RunQueue;
      maxActiveStagesPerRun?: number;
      resumeAckMs?: number;
      executionMode?: StageExecutionMode;
      stageProcessLauncher?: StageProcessLauncher;
      browser?: StageBrowserSupport;
      /** Owner of the entry point that created this manager; used when no run is involved. */
      entryOwner: OwnerScope;
      artifacts?: ArtifactHostServices;
      /** Host memories. Default: the folders under `$STAGEFLOW_HOME`. */
      memories?: MemoryStorePort;
      /** With store-backed pipelines or tasks, restore that project's files before the run reads them. */
      syncCatalog?: (owner: OwnerScope, projectRoot: string) => Promise<void>;
      /** The Host's inbound event store, pruned by retention whatever store it is. */
      inboundEvents?: () => import("../inbound/inboundEventStore.js").InboundEventStore | undefined;
      /** The channel connections of a run's owner. */
      channelHost?: (owner: OwnerScope) => ChannelHost | undefined;
      emailHost?: EmailHost;
      a2aStore?: A2aStorage;
      knownWritableProjectRoots?: () =>
        | Iterable<string>
        | Promise<Iterable<string>>;
      freeSpaceReader?: FreeSpaceReader;
      /** Test-only: await before materialize when activating a queued run. */
      onBeforeQueuedMaterialize?: (runId: string) => void | Promise<void>;
    },
  ) {
    if (engineShadowEnabled()) options.store = observeRunStore(options.store);
    this.cwd = options.cwd ?? process.cwd();
    this.projectRoot = options.projectRoot ?? this.cwd;
    this.isGitProject = options.isGitProject ?? false;
    this.a2aStore = options.a2aStore;
    this.maxConcurrent =
      options.maxConcurrent ??
      readMaxConcurrentFromGlobal() ??
      parseMaxConcurrent(process.env.STAGEFLOW_MAX_CONCURRENT_RUNS);
    this.maxQueued =
      options.maxQueued ?? parseMaxQueued(process.env.STAGEFLOW_MAX_QUEUED);
    this.maxConcurrentPerProject = options.maxConcurrentPerProject;
    this.runQueue = options.runQueue ?? new LocalRunQueue();
    this.callerQuotas = new Map(
      Object.entries(options.callerQuotas ?? {}).map(([id, n]) => [
        id.toLowerCase(),
        n,
      ]),
    );
    this.maxActiveStagesPerRun = readMaxActiveStagesPerRun(
      process.env,
      options.maxActiveStagesPerRun,
    );
    this.executionMode = readStageExecutionMode(
      process.env,
      options.executionMode,
    );
    this.stageProcessLauncher =
      options.stageProcessLauncher ?? new StageProcessLauncher();
    this.hitl = new StageHitlController({
      store: options.store,
      seams: options.seams,
    });
    this.holdCallerWork();
  }

  /**
   * Makes what a caller asks of a run work of the Host serving the store, also when an embedding Host calls outside
   * a request, so an owner other than the Host owner is held to its limits.
   */
  private holdCallerWork(): void {
    const methods = this as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    for (const name of CALLER_WORK) {
      const run = methods[name]!.bind(this);
      methods[name] = (...args) => this.asRunOwner(this.callerOwner(), () => run(...args));
    }
  }

  getMaxConcurrent(): number {
    return this.maxConcurrent;
  }

  setMaxConcurrent(n: number): CapacityHealth {
    const parsed = parseSlotCount(n);
    if (parsed === undefined) {
      throw new Error(INVALID_SLOT_COUNT_MESSAGE);
    }
    this.maxConcurrent = parsed;
    writeMaxConcurrentToGlobal(parsed);
    return this.getHealth();
  }

  getActiveCount(): number {
    return this.active.size;
  }

  stopAcceptingWork(): void {
    this.workGate.stop();
  }

  isAcceptingWork(): boolean {
    return this.workGate.isAccepting();
  }

  pauseForUpdate(): void {
    this.workGate.pauseForUpdate();
  }

  resumeAfterUpdate(): void {
    if (!this.workGate.resumeAfterUpdate()) return;
    void this.resumeStalledSchedules().catch((err: unknown) => {
      log.error("resume.after_update_failed", err instanceof Error ? err.message : String(err));
    });
  }

  private refuseNewWork(): { ok: false; reason: string; status: 503; code: "host_updating" | "shutting_down" } | null {
    return this.workGate.refuse();
  }

  async drainActiveStages(options: {
    deadlineMs: number;
    isEscalated?: () => boolean;
  }  ): Promise<{ forced: boolean }> {
    interruptEngineShadows();
    return drainStageProcesses(
      {
        store: this.options.store,
        launcher: this.stageProcessLauncher,
        haltAll: () => this.workGate.haltAll(),
      },
      options,
    );
  }

  getActiveRunIds(): string[] {
    return [...this.active.keys()];
  }

  /**
   * Runs that may have a running stage: the active ones, and next-engine runs an operator action woke,
   * which are not in the active list.
   */
  getRunIdsWithLiveStages(): string[] {
    return [...new Set([...this.active.keys(), ...this.nextEngine.drivingRunIds()])];
  }

  getActiveStageProcessList(): ReturnType<StageProcessLauncher["getActiveStageProcesses"]> {
    return this.stageProcessLauncher?.getActiveStageProcesses() ?? [];
  }

  getHealth(): CapacityHealth {
    const activeRunIds = this.getActiveRunIds();
    const activeCount = this.getActiveCount();
    const maxConcurrent = this.getMaxConcurrent();
    const maxActiveStageProcessesRaw = readMaxActiveStageProcesses(process.env);
    const activeStageProcesses =
      this.stageProcessLauncher?.activeCount() ?? 0;
    const limits = getContainerLimits();
    return {
      ok: true,
      activeRunIds,
      activeCount,
      maxConcurrent,
      slotsAvailable: Math.max(0, maxConcurrent - activeCount),
      queuedCount: this.queuedIds.size,
      activeStageProcesses,
      maxActiveStageProcesses: Number.isFinite(maxActiveStageProcessesRaw)
        ? maxActiveStageProcessesRaw
        : null,
      stage_env_passthrough:
        process.env[STAGE_ENV_PASSTHROUGH]?.trim() === "all",
      proxy: proxyHealthFields(process.env),
      container: {
        max_old_space_size_mb: limits.maxOldSpaceSizeMb,
        max_active_stage_processes: limits.maxActiveStageProcesses,
        memory_limit_bytes: limits.memoryLimitBytes ?? null,
        source: limits.source,
      },
      cache: { root: hostPathForDisplay(stageflowCacheRoot()) },
    };
  }

  getPerProjectCapacity(): {
    maxConcurrent: number | undefined;
    projects: Array<{
      project_root: string;
      activeCount: number;
      maxConcurrent: number | undefined;
    }>;
  } {
    const byRoot = new Map<string, number>();
    for (const entry of this.active.values()) {
      const root = entry.projectRoot ?? this.projectRoot;
      byRoot.set(root, (byRoot.get(root) ?? 0) + 1);
    }
    return {
      maxConcurrent: this.maxConcurrentPerProject,
      projects: [...byRoot.entries()].map(([project_root, activeCount]) => ({
        project_root,
        activeCount,
        maxConcurrent: this.maxConcurrentPerProject,
      })),
    };
  }

  private countActiveForProject(projectRoot: string): number {
    const normalized = normalizeCatalogPath(projectRoot);
    let n = 0;
    for (const entry of this.active.values()) {
      const root = normalizeCatalogPath(entry.projectRoot ?? this.projectRoot);
      if (root === normalized) n += 1;
    }
    return n;
  }

  private countActiveForCaller(callerId: string): number {
    const normalized = callerId.toLowerCase();
    let n = 0;
    for (const entry of this.active.values()) {
      if (entry.callerId?.toLowerCase() === normalized) n += 1;
    }
    return n;
  }

  private callerQuotaLimit(callerId: string | null | undefined): number | undefined {
    if (callerId === null || callerId === undefined || callerId === "") {
      return undefined;
    }
    return this.callerQuotas.get(callerId.toLowerCase());
  }

  /** Capacity plus on-demand durable-root disk breakdown (KTD16). */
  async getHealthWithDisk(): Promise<CapacityHealth> {
    const base = this.getHealth();
    try {
      const home = globalStageflowHome();
      const now = Date.now();
      const cached = this.publishedStoreHealthCache;
      const { PUBLISHED_ARTIFACT_REPORT_TTL_MS } = await import("../artifacts/storeInventory.js");
      if (cached !== undefined && cached.home === home && now - cached.at < PUBLISHED_ARTIFACT_REPORT_TTL_MS) {
        return { ...base, disk: cached.disk, artifact_store: { computed_at: cached.computedAt, stale: false } };
      }
      let disk = await durableRootDiskBreakdown(home);
      const artifacts = hostArtifactStore(this.options.store, this.options.artifacts);
      if (artifacts !== undefined) {
        const { readPublishedArtifactStoreReport, enrichDiskBreakdownWithPublishedArtifactCounts } =
          await import("../artifacts/storeInventory.js");
        const report = await readPublishedArtifactStoreReport(artifacts, this.options.entryOwner, home);
        disk = enrichDiskBreakdownWithPublishedArtifactCounts(disk, report);
      }
      const computedAt = new Date().toISOString();
      this.publishedStoreHealthCache = { home, at: Date.now(), computedAt, disk };
      return { ...base, disk, artifact_store: { computed_at: computedAt, stale: false } };
    } catch {
      return {
        ...base,
        disk: {
          runs_bytes: 0,
          worktrees_bytes: 0,
          repos_bytes: 0,
          state_db_bytes: 0,
          a2a_artifacts_bytes: 0,
          artifacts_bytes: 0,
          published_artifact_count: 0,
          indexed_artifact_count: 0,
          published_version_count: 0,
          cache_bytes: 0,
          free_bytes: 0,
        },
      };
    }
  }

  /**
   * The owner a call on one run acts for: the request's owner (HTTP, MCP and the CLI set one, and
   * a run's own work runs as its owner), else this manager's entry owner. Another owner's run reads
   * as not found.
   */
  private callerOwner(): OwnerScope {
    try {
      return getRequestOwner();
    } catch (err) {
      if (err instanceof OwnerScopeError && err.code === "OWNER_SCOPE_MISSING") return this.options.entryOwner;
      throw err;
    }
  }

  /** Refresh cached `disk_bytes` for one run after a terminal transition. */
  async refreshRunDiskBytes(owner: OwnerScope, runId: string): Promise<void> {
    await refreshRunDiskUsage(this.options.store, owner, runId);
  }

  getHitlController(): StageHitlController {
    return this.hitl;
  }

  /**
   * KTD7/KTD8: discover waiting stages from the store; leave waiting; do not
   * auto-resume. Registers each waiting run into the active set (capacity)
   * and re-acquires checkout leases from durable checkout_root (even over soft max).
   */
  async attachWaitingStages(): Promise<
    Array<{ runId: string; stageId: string }>
  > {
    const found: Array<{ runId: string; stageId: string }> = [];
    const runs = await runEffect(
      Effect.gen(function* () {
        const runStore = yield* RunStoreService;
        return yield* runStore.listRunsAllOwners({ origin: "any" });
      }).pipe(Effect.provide(runStoreFromInstance(this.options.store))),
    );
    for (const { owner, row: summary } of runs) {
      if (summary.status !== "running") continue;
      let detail;
      try {
        detail = await this.options.store.readRun(owner, summary.run_id);
      } catch {
        continue;
      }
      const waitingStages = detail.stages.filter(
        (s) => s.status === "waiting_for_input",
      );
      if (waitingStages.length === 0) continue;

      const runId = summary.run_id;

      if (this.active.has(runId)) {
        for (const stage of waitingStages) {
          found.push({ runId, stageId: stage.stage_id });
          this.attachedWaiting.add(`${runId}\0${stage.stage_id}`);
        }
        continue;
      }

      let checkoutKey: string | undefined;
      let durableCheckoutRoot: string | undefined;
      let attachCallerId: string | null = null;
      let attachProjectRoot: string | undefined;
      try {
        const meta = await this.options.store.readRunMeta(owner, runId);
        attachCallerId = meta.caller_id ?? null;
        attachProjectRoot = meta.project_root
          ? normalizeCatalogPath(meta.project_root)
          : undefined;
        const kind = derivedBindingKindFromMeta(meta);
        if (kind === "checkout") {
          const checkoutRoot = meta.checkout_root;
          if (checkoutRoot !== undefined && checkoutRoot !== "") {
            durableCheckoutRoot = checkoutRoot;
            checkoutKey = await toCheckoutLeaseKey(checkoutRoot);
          }
        }
      } catch (err) {
        log
          .child({ run_id: runId })
          .error(
            "attach.checkout_root_failed",
            `invariant: attach failed reading checkout_root for run ${runId}; tracking without checkout lease: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
      }

      const conflictHolder = this.findActiveCheckoutConflict(
        runId,
        checkoutKey,
        durableCheckoutRoot,
      );
      if (conflictHolder !== undefined) {
        const reason = `duplicate_checkout_attach: checkout already held by ${conflictHolder}`;
        await this.quarantineAttachRun(owner, runId, waitingStages, reason);
        continue;
      }

      if (checkoutKey !== undefined) {
        this.checkoutLeases.set(checkoutKey, runId);
      }

      this.active.set(runId, {
        checkoutKey,
        durableCheckoutRoot,
        projectRoot: attachProjectRoot,
        callerId: attachCallerId,
        generation: ++this.trackingGeneration,
      });
      for (const stage of waitingStages) {
        found.push({ runId, stageId: stage.stage_id });
        this.attachedWaiting.add(`${runId}\0${stage.stage_id}`);
      }
    }
    return found;
  }

  hasActiveWorker(runId: string, stageId: string): boolean {
    if (this.stageProcessLauncher === undefined) {
      return false;
    }
    return this.stageProcessLauncher
      .getActiveStageProcesses()
      .some((entry) => entry.runId === runId && entry.stageId === stageId);
  }

  async sweepBrowserSessions(): Promise<{ closed: string[]; released: string[] }> {
    const support = this.browserSupport();
    const isRunLive = createRunLiveness(this.options.store);
    await stageProfileLock(support)
      .reclaimStale(isRunLive)
      .catch(() => 0);
    return sweepOrphanBrowserSessions({
      isRunLive,
      host: support.host,
      ...(support.runner !== undefined ? { runner: support.runner } : {}),
      ...(support.closeWaitMs !== undefined
        ? { closeWaitMs: support.closeWaitMs }
        : {}),
      ...(support.socketRoot !== undefined
        ? { socketRoot: support.socketRoot }
        : {}),
    });
  }

  async resumeNextEngineRuns(): Promise<void> {
    const runs = await this.options.store.listRunsAllOwners({ status: "running", origin: "any" });
    const ids: Array<{ owner: OwnerScope; runId: string }> = [];
    for (const { owner, row: run } of runs) {
      const meta = await this.options.store.readRunMeta(owner, run.run_id).catch(() => undefined);
      if (meta?.engine === "next") ids.push({ owner, runId: run.run_id });
    }
    const started = await this.nextEngine.resumeRunning(ids);
    for (const item of started) {
      const tracked = await this.ensureResumeTracked(item.owner, item.runId);
      if (tracked.ok) this.registerResumeUntrack(item.runId, item.done);
    }
  }

  dropNextEngineLoops(): void {
    this.nextEngine.drop();
  }

  private async loadNextEngineContext(owner: OwnerScope, runId: string): Promise<NextEngineRunContext | undefined> {
    const meta = await this.options.store.readRunMeta(owner, runId).catch(() => undefined);
    if (meta?.engine !== "next" || meta.pipeline_dag === undefined) return undefined;
    const loaded = await loadRunContext(this.options.store, owner, runId, meta.project_root ?? this.projectRoot);
    let originalDag = loaded.meta.pipeline_dag ?? meta.pipeline_dag;
    const runEvents = this.runEvents(this.options.store);
    if (runEvents !== undefined) {
      const events = await runEvents.read(owner, runId);
      const started = events.find((item) => item.event.type === "RunStarted");
      if (started?.event.type === "RunStarted") originalDag = started.event.dag;
    }
    const binding = stageBindingEnvFromRun({
      meta: loaded.meta,
      task: loaded.task,
      runWorkspaceDir: loaded.workspaceDir,
      hostEnv: process.env,
    });
    return {
      owner,
      runId,
      workspaceDir: loaded.workspaceDir,
      pipelineId: loaded.loaded.pipeline.id,
      revision: loaded.meta.catalog_revision ?? null,
      originalDag,
      loaded: loaded.loaded,
      task: loaded.task,
      agent: this.options.agent,
      store: this.options.store,
      maxActiveStages: this.maxActiveStagesPerRun,
      skipGates: loaded.meta.skip_gates,
      executionMode: this.executionMode,
      factoryCwd: meta.project_root ?? this.projectRoot,
      checkoutRoot: loaded.meta.checkout_root,
      hitl: this.hitl,
      operatorCatalog: this.options.operatorCatalog,
      browser: this.browserSupport(),
      ...this.hostStageFields(owner),
      stageProcessLauncher: this.stageProcessLauncher,
      functionRouteInvoker: this.options.functionRouteInvoker,
      stageBinding: binding,
    };
  }

  private runEvents(store: RunStore): RunEventStore | undefined {
    return this.options.runEvents ?? runEventStoreFromStore(store);
  }

  private async isNextEngine(owner: OwnerScope, runId: string): Promise<boolean> {
    const meta = await this.options.store.readRunMeta(owner, runId).catch(() => undefined);
    return meta?.engine === "next";
  }

  async reconcileOrphanedStages(): Promise<{
    reconciled: Array<{ runId: string; stageId: string; reason: string }>;
  }> {
    const reconciled: Array<{
      runId: string;
      stageId: string;
      reason: string;
    }> = [];
    const runs = await this.options.store.listRunsAllOwners({ origin: "any" });

    for (const { owner, row: summary } of runs) {
      let meta;
      try {
        meta = await this.options.store.readRunMeta(owner, summary.run_id);
      } catch (err) {
        log
          .child({ run_id: summary.run_id })
          .error(
            "reconcile.read_meta_failed",
            `reconcileOrphanedStages: failed to read run meta ${summary.run_id}: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        continue;
      }

      if (meta.status === "queued") continue;
      if (meta.engine === "next" && (meta.status === "running" || meta.status === undefined)) continue;

      let detail;
      try {
        detail = await this.options.store.readRun(owner, summary.run_id);
      } catch (err) {
        log
          .child({ run_id: summary.run_id })
          .error(
            "reconcile.read_run_failed",
            `reconcileOrphanedStages: failed to read run ${summary.run_id}: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        continue;
      }

      const runId = summary.run_id;
      const cancelled = meta.status === "cancelled";
      let runChanged = false;

      for (const stage of detail.stages) {
        if (cancelled) {
          if (
            stage.status !== "pending" &&
            stage.status !== "running" &&
            stage.status !== "waiting_for_input"
          ) {
            continue;
          }
          try {
            if (stage.status === "pending") {
              await this.options.store.appendStageEvent(owner, runId, stage.stage_id, {
                event: "skipped",
              });
            } else {
              await markStageInterrupted({
                owner,
                store: this.options.store,
                runId,
                stageId: stage.stage_id,
                reason: OPERATOR_CANCEL_REASON,
                status: "failed",
              });
            }
            reconciled.push({
              runId,
              stageId: stage.stage_id,
              reason: OPERATOR_CANCEL_REASON,
            });
            runChanged = true;
            log
              .child({ run_id: runId, stage_id: stage.stage_id })
              .error(
                "reconcile.orphaned_stage",
                `reconcileOrphanedStages: terminalized orphaned stage ${runId}/${stage.stage_id}: ${OPERATOR_CANCEL_REASON}`,
                { reason: OPERATOR_CANCEL_REASON },
              );
          } catch (err) {
            log
              .child({ run_id: runId, stage_id: stage.stage_id })
              .error(
                "reconcile.stage_failed",
                `reconcileOrphanedStages: failed to reconcile ${runId}/${stage.stage_id}: ${
                  err instanceof Error ? err.message : String(err)
                }`,
              );
          }
          continue;
        }

        if (stage.status !== "running") continue;
        if (this.hasActiveWorker(runId, stage.stage_id)) continue;

        try {
          await markStageInterrupted({
            owner,
            store: this.options.store,
            runId,
            stageId: stage.stage_id,
            reason: STARTUP_RECONCILE_REASON,
            status: "interrupted",
          });
          reconciled.push({
            runId,
            stageId: stage.stage_id,
            reason: STARTUP_RECONCILE_REASON,
          });
          runChanged = true;
          log
            .child({ run_id: runId, stage_id: stage.stage_id })
            .error(
              "reconcile.orphaned_stage",
              `reconcileOrphanedStages: interrupted orphaned stage ${runId}/${stage.stage_id}: ${STARTUP_RECONCILE_REASON}`,
              { reason: STARTUP_RECONCILE_REASON },
            );
        } catch (err) {
          log
            .child({ run_id: runId, stage_id: stage.stage_id })
            .error(
              "reconcile.stage_failed",
              `reconcileOrphanedStages: failed to reconcile ${runId}/${stage.stage_id}: ${
                err instanceof Error ? err.message : String(err)
              }`,
            );
        }
      }

      if (runChanged && !cancelled) {
        try {
          await syncRunStatusFromStages(this.options.store, owner, runId);
        } catch (err) {
          log
            .child({ run_id: runId })
            .error(
              "reconcile.sync_status_failed",
              `reconcileOrphanedStages: failed to sync run status for ${runId}: ${
                err instanceof Error ? err.message : String(err)
              }`,
            );
        }
      }
    }

    if (reconciled.length > 0) {
      log.error(
        "reconcile.complete",
        `reconcileOrphanedStages: reconciled ${reconciled.length} orphaned stage(s)`,
        { count: reconciled.length },
      );
    }

    return { reconciled };
  }

  async autoResumeInterruptedStages(): Promise<{
    resumed: Array<{ runId: string; stageId: string }>;
    capped: Array<{ runId: string; stageId: string }>;
    skipped: Array<{ runId: string; stageId: string; reason: string }>;
  }> {
    const resumed: Array<{ runId: string; stageId: string }> = [];
    const capped: Array<{ runId: string; stageId: string }> = [];
    const skipped: Array<{ runId: string; stageId: string; reason: string }> =
      [];
    if (!isAutoResumeInterruptedEnabled()) {
      return { resumed, capped, skipped };
    }
    const maxAutoResumes = parseMaxAutoResumes();
    const interrupted =
      await this.options.store.listInterruptedStageExecutionsAllOwners();
    for (const { owner, row: execution } of interrupted) {
      const runId = execution.run_id;
      const stageId = execution.stage_id;
      if (await this.isNextEngine(owner, runId)) {
        skipped.push({ runId, stageId, reason: "next engine resumes from its log" });
        continue;
      }
      const attempt = execution.attempt;
      const latest = await this.options.store.getLatestStageExecution(
        owner,
        runId,
        stageId,
      );
      if (latest === null || latest.attempt !== attempt) {
        skipped.push({
          runId,
          stageId,
          reason: "interrupted attempt is not the latest",
        });
        continue;
      }
      if (execution.auto_resume_count >= maxAutoResumes) {
        try {
          await markStageInterrupted({
            owner,
            store: this.options.store,
            runId,
            stageId,
            reason: AUTO_RESUME_CAPPED_REASON,
            status: "interrupted",
            attemptCtx: attemptContext(attempt),
          });
          capped.push({ runId, stageId });
          log
            .child({ run_id: runId, stage_id: stageId, attempt })
            .info(
              "auto_resume.capped",
              `autoResumeInterruptedStages: capped ${runId}/${stageId} at ${execution.auto_resume_count}`,
              { auto_resume_count: execution.auto_resume_count },
            );
        } catch (err) {
          skipped.push({
            runId,
            stageId,
            reason: err instanceof Error ? err.message : String(err),
          });
        }
        continue;
      }
      try {
        await this.options.store.updateStageExecution(owner, runId, stageId, attempt, {
          auto_resume_count: execution.auto_resume_count + 1,
        });
        const result = await this.asRunOwner(owner, () =>
          this.resumeTimedOutStage(runId, stageId, {
            source: "auto",
          }),
        );
        if (result.ok) {
          resumed.push({ runId, stageId });
        } else {
          skipped.push({
            runId,
            stageId,
            reason: result.reason ?? "auto resume failed",
          });
        }
      } catch (err) {
        skipped.push({
          runId,
          stageId,
          reason: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return { resumed, capped, skipped };
  }

  async resumeStalledSchedules(): Promise<Array<{ runId: string }>> {
    const resumed: Array<{ runId: string }> = [];
    const runs = await this.options.store.listRunsAllOwners({ origin: "any" });
    for (const { owner, row: summary } of runs) {
      if (summary.status !== "running") continue;
      const runId = summary.run_id;
      if (this.active.has(runId)) continue;
      const meta = await this.options.store.readRunMeta(owner, runId).catch(() => undefined);
      if (meta?.engine === "next") continue;
      try {
        if (await this.asRunOwner(owner, () => this.tryResumeStalledSchedule(owner, runId))) {
          resumed.push({ runId });
        }
      } catch (err) {
        log
          .child({ run_id: runId })
          .error(
            "resume.stalled_failed",
            `resumeStalledSchedules: failed to resume ${runId}: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
      }
    }
    return resumed;
  }

  /** Rebuild in-memory admission queue from persisted `queued` rows (R27). */
  async reenqueuePersistedQueuedRuns(): Promise<void> {
    const queued = await this.options.store.listRunsAllOwners({ status: "queued", origin: "any" });
    const ordered = [...queued].sort((a, b) =>
      a.row.created_at.localeCompare(b.row.created_at),
    );
    for (const { owner, row } of ordered) {
      if (this.queuedIds.has(row.run_id)) continue;
      const root = normalizeCatalogPath(row.project_root ?? this.projectRoot);
      let callerId: string | null = null;
      try {
        callerId = (await this.options.store.readRunMeta(owner, row.run_id)).caller_id ?? null;
      } catch {
        /* the run's queue entry still stands when its row cannot be read */
      }
      await this.enqueueQueued(owner, {
        runId: row.run_id,
        projectRoot: root,
        createdAt: row.created_at,
        callerId,
      });
      this.queuedDone.ensure(row.run_id);
    }
    await this.drainAdmissionQueue();
  }

  /** Called when a stage's gate stops accepting operator input (answered, abandoned) or a run is cancelled (no stage id). */
  onGateClosed(listener: (runId: string, stageId?: string) => void): () => void {
    this.gateClosedListeners.add(listener);
    return () => {
      this.gateClosedListeners.delete(listener);
    };
  }

  /** Awaited (bounded by the browser support) before a stage's or run's browser is torn down; stageId absent means the whole run. */
  beforeBrowserTeardown(
    listener: (input: { runId: string; stageId?: string }) => Promise<void> | void,
  ): () => void {
    this.beforeBrowserTeardownListeners.add(listener);
    return () => {
      this.beforeBrowserTeardownListeners.delete(listener);
    };
  }

  /** Called once the Host stops accepting work (drain start). */
  onShutdown(listener: () => void): () => void {
    return this.workGate.onShutdown(listener);
  }

  private browserSupport(): StageBrowserSupport {
    const base = this.options.browser ?? (this.ownedBrowser ??= defaultStageBrowserSupport(storedBrowserOwners(this.options.store, this.options.entryOwner)));
    if (this.beforeBrowserTeardownListeners.size === 0) return base;
    return {
      ...base,
      beforeTeardown: async (input) => {
        await Promise.all([
          base.beforeTeardown?.(input),
          ...[...this.beforeBrowserTeardownListeners].map(async (listener) => {
            try {
              await listener(input);
            } catch {
              // listeners must not block teardown
            }
          }),
        ]);
      },
    };
  }

  private hostStageFields(owner: OwnerScope): { artifacts?: ArtifactHostServices; memories?: MemoryStorePort; channelHost?: ChannelHost; email?: EmailHost } {
    const channelHost = this.options.channelHost?.(owner);
    return {
      ...(this.options.emailHost ? { email: this.options.emailHost } : {}),
      ...(this.options.artifacts ? { artifacts: this.options.artifacts } : {}),
      ...(this.options.memories !== undefined ? { memories: this.options.memories } : {}),
      ...(channelHost ? { channelHost } : {}),
    };
  }

  private browserOption(): { browser: StageBrowserSupport } {
    return { browser: this.browserSupport() };
  }

  private notifyGateClosed(runId: string, stageId?: string): void {
    for (const listener of [...this.gateClosedListeners]) {
      try {
        listener(runId, stageId);
      } catch {
        // listeners must not affect run control
      }
    }
  }

  async abandonStage(
    runId: string,
    stageId: string,
    actor?: OperatorActor,
  ): Promise<AbandonStageResult> {
    const owner = this.callerOwner();
    if (await this.isNextEngine(owner, runId)) return this.nextEngine.abandon(owner, runId, stageId, actor);
    let detail;
    try {
      detail = await this.options.store.readRun(owner, runId);
    } catch {
      return { ok: false, reason: `Run not found: ${runId}`, status: 404 };
    }

    const stageSnap = detail.stages.find((s) => s.stage_id === stageId);
    if (!stageSnap) {
      return {
        ok: false,
        reason: `Stage not found: ${stageId}`,
        status: 404,
      };
    }

    if (stageSnap.status === "waiting_for_input") {
      return {
        ok: false,
        reason: `Stage is waiting for input and cannot be abandoned`,
        status: 409,
      };
    }

    if (stageSnap.status !== "running") {
      return {
        ok: false,
        reason: `Stage is not running (status=${stageSnap.status})`,
        status: 409,
      };
    }

    this.notifyGateClosed(runId, stageId);
    const halt = this.workGate.ensureHalt(runId);
    (halt.abandoned ??= new Map()).set(stageId, {
      reason: OPERATOR_ABANDON_REASON,
      ...(actor ? { actor } : {}),
    });
    // A live scheduler that owns the stage writes the failure; this method writes it only when there is none.
    let scheduled = halt.stageAborts?.has(stageId) === true;
    halt.stageAborts?.get(stageId)?.abort(OPERATOR_ABANDON_REASON);
    if (this.stageProcessLauncher !== undefined) {
      const active = this.stageProcessLauncher
        .getActiveStageProcesses()
        .filter((entry) => entry.runId === runId);
      const targetActive = active.some((entry) => entry.stageId === stageId);
      if (targetActive) {
        scheduled = true;
        const otherLive = detail.stages.some(
          (stage) =>
            stage.stage_id !== stageId &&
            (stage.status === "pending" ||
              stage.status === "running" ||
              stage.status === "waiting_for_input" ||
              stage.status === "interrupted"),
        );
        if (otherLive) {
          await this.stageProcessLauncher.cancelStage(runId, stageId);
        } else {
          await this.stageProcessLauncher.cancelRun(runId);
        }
      }
    }
    await teardownStageBrowser(
      this.browserSupport(),
      {
        runId,
        runDir: this.options.store.getWorkspaceDir(runId),
        stageId,
        events: () => this.options.store.listStageEvents(owner, runId, stageId),
      },
    ).catch(() => undefined);

    const latest = await this.options.store.getLatestStageExecution(owner, runId, stageId).catch(() => null);
    const readRecorded = () => this.options.store
      .listStageEvents(owner, runId, stageId, latest?.attempt)
      .catch(() => []);
    let recorded = await readRecorded();
    const deadline = Date.now() + ABANDON_RECORD_WAIT_MS;
    while (scheduled && !recorded.some((event) => event.event === "failed") && Date.now() < deadline) {
      await sleepWithSignal(20);
      recorded = await readRecorded();
    }
    if (!recorded.some((event) => event.event === "failed")) {
      await markStageInterrupted({
        ...(actor ? { actor } : {}),
        owner,
        store: this.options.store,
        runId,
        stageId,
        reason: OPERATOR_ABANDON_REASON,
        status: "failed",
      });
    }
    if (
      this.retryCoordinator.isActive(runId) &&
      this.retryCoordinator.getActiveRoots(runId)?.has(stageId)
    ) {
      this.retryCoordinator.signalExternalRetryRootTerminal(runId, stageId);
    }
    await syncRunStatusFromStages(this.options.store, owner, runId);

    const after = await this.options.store.readRun(owner, runId);
    const hasWaiting = after.stages.some(
      (s) => s.status === "waiting_for_input",
    );
    if (
      !hasWaiting &&
      !(await createRunLiveness(this.options.store)(runId).catch(() => true))
    ) {
      await teardownRunBrowsers(
        this.browserSupport(),
        {
          runId,
          runDir: this.options.store.getWorkspaceDir(runId),
          events: (stageId) => this.options.store.listStageEvents(owner, runId, stageId),
        },
      ).catch(() => undefined);
    }
    // A sibling still running keeps the run's slot, checkout lease and scheduling halt, so the cap holds and a later
    // cancel or shutdown can still stop the run. Pending stages do not count: the scheduler halts after a failure.
    const otherLiveAfter = after.stages.some(
      (stage) => stage.stage_id !== stageId && stage.status === "running",
    );
    if (!hasWaiting && !otherLiveAfter && this.active.has(runId)) {
      this.removeActiveEntry(runId, false);
    }

    return { ok: true, runId, stageId };
  }

  async cancelRun(runId: string, reason: string, actor?: OperatorActor): Promise<CancelRunResult> {
    const owner = this.callerOwner();
    let meta;
    try {
      meta = await this.options.store.readRunMeta(owner, runId);
    } catch {
      return { ok: false, reason: `Run not found: ${runId}`, status: 404 };
    }

    const trimmedReason = reason.trim();
    if (meta.engine === "next") {
      if (trimmedReason.length === 0) {
        return { ok: false, reason: "Cancel reason is required", status: 400 };
      }
      if (meta.status === "cancelled") return { ok: true, runId };
      if (meta.status === "succeeded" || meta.status === "failed") {
        return { ok: false, reason: `Run is ${meta.status} and cannot be cancelled`, status: 409 };
      }
      const result = await this.nextEngine.cancel(owner, runId, trimmedReason, actor);
      if (!result.ok) return result;
      this.notifyGateClosed(runId);
      await finaliseStoredRunManifest(this.options.store, owner, runId).catch(() => undefined);
      await this.refreshRunDiskBytes(owner, runId).catch(() => undefined);
      await this.interruptLiveStages(owner, runId, actor);
      await teardownRunBrowsers(
        this.browserSupport(),
        {
          runId,
          runDir: this.options.store.getWorkspaceDir(runId),
          events: (stageId) => this.options.store.listStageEvents(owner, runId, stageId),
        },
      ).catch(() => undefined);
      return result;
    }
    if (trimmedReason.length === 0) {
      return {
        ok: false,
        reason: "Cancel reason is required",
        status: 400,
      };
    }

    if (meta.status === "cancelled") {
      await this.interruptLiveStages(owner, runId, actor);
      return { ok: true, runId };
    }

    if (meta.status === "failed") {
      // A run reads failed as soon as one stage fails, while its siblings may still run (an abandon does this).
      // Cancel then stops what is still live and keeps the failed status.
      const live = (await this.options.store.readRun(owner, runId)).stages.some(
        (stage) => stage.status === "running" || stage.status === "waiting_for_input",
      );
      if (live || this.active.has(runId)) {
        this.notifyGateClosed(runId);
        await this.interruptLiveStages(owner, runId, actor);
        await teardownRunBrowsers(
          this.browserSupport(),
          {
            runId,
            runDir: this.options.store.getWorkspaceDir(runId),
            events: (stageId) => this.options.store.listStageEvents(owner, runId, stageId),
          },
        ).catch(() => undefined);
        return { ok: true, runId };
      }
    }

    if (meta.status === "succeeded" || meta.status === "failed") {
      return {
        ok: false,
        reason: `Run is ${meta.status} and cannot be cancelled`,
        status: 409,
      };
    }

    await runEffect(
      Effect.gen(function* () {
        const runStore = yield* RunStoreService;
        yield* runStore.updateRunStatus(owner, runId, "cancelled");
      }).pipe(Effect.provide(runStoreFromInstance(this.options.store))),
    );
    this.notifyGateClosed(runId);
    await runEffect(
      Effect.gen(function* () {
        const runStore = yield* RunStoreService;
        yield* runStore.setCancelReason(owner, runId, trimmedReason);
      }).pipe(Effect.provide(runStoreFromInstance(this.options.store))),
    );
    await finaliseStoredRunManifest(this.options.store, owner, runId).catch(
      () => undefined,
    );
    await this.refreshRunDiskBytes(owner, runId).catch(() => undefined);

    const halt = this.workGate.haltFor(runId);
    if (halt !== undefined) {
      halt.halted = true;
      halt.cancelled = actor ? { actor } : {};
      for (const abort of halt.stageAborts?.values() ?? []) abort.abort(OPERATOR_CANCEL_REASON);
    }

    this.queuedIds.delete(runId);
    await this.runQueue.remove(ownerScope(meta.ownerScope), runId);
    this.pendingQueuedStarts.delete(runId);
    this.queuedDone.resolve(runId, {
      ok: false,
      outcome: "cancelled",
      runDir: this.options.store.getWorkspaceDir(runId),
      runId,
      reason: trimmedReason,
    });

    if (this.stageProcessLauncher !== undefined) {
      await this.stageProcessLauncher.cancelRun(runId);
    }
    await this.terminalizeCancelledStages(owner, runId, actor);
    await teardownRunBrowsers(
      this.browserSupport(),
      {
          runId,
          runDir: this.options.store.getWorkspaceDir(runId),
          events: (stageId) => this.options.store.listStageEvents(owner, runId, stageId),
        },
    );

    if (this.active.has(runId)) {
      this.removeActiveEntry(runId, false);
    }

    return { ok: true, runId };
  }

  private async terminalizeCancelledStages(owner: OwnerScope, runId: string, actor?: OperatorActor): Promise<void> {
    const detail = await this.options.store.readRun(owner, runId);
    for (const stage of detail.stages) {
      const events = await this.options.store.listStageEvents(owner, runId, stage.stage_id);
      const status = stageStatusFromEvents(events);
      if (status === "pending") {
        await this.options.store.appendStageEvent(owner, runId, stage.stage_id, { event: "skipped", ...(actor ? { actor } : {}) });
        continue;
      }
      if (status !== "running" && status !== "waiting_for_input") {
        continue;
      }
      const wasWaiting = status === "waiting_for_input";
      await markStageInterrupted({
        owner,
        store: this.options.store,
        runId,
        stageId: stage.stage_id,
        reason: OPERATOR_CANCEL_REASON,
        status: "failed",
        ...(actor ? { actor } : {}),
      });
      if (
        this.retryCoordinator.isActive(runId) &&
        this.retryCoordinator.getActiveRoots(runId)?.has(stage.stage_id)
      ) {
        this.retryCoordinator.signalExternalRetryRootTerminal(runId, stage.stage_id);
      }
      if (wasWaiting) {
        this.hitl.clearLiveWait(runId, stage.stage_id);
      }
    }
  }

  private async interruptLiveStages(owner: OwnerScope, runId: string, actor?: OperatorActor): Promise<void> {
    const halt = this.workGate.haltFor(runId);
    if (halt !== undefined) {
      halt.halted = true;
      halt.cancelled = actor ? { actor } : {};
      for (const abort of halt.stageAborts?.values() ?? []) abort.abort(OPERATOR_CANCEL_REASON);
    }
    if (this.stageProcessLauncher !== undefined) {
      await this.stageProcessLauncher.cancelRun(runId);
    }
    await this.terminalizeCancelledStages(owner, runId, actor);
    if (this.active.has(runId)) {
      this.removeActiveEntry(runId, false);
    }
  }

  setA2aStore(store: A2aStorage): void {
    this.a2aStore = store;
  }

  async deleteRun(
    runId: string,
    options: { force?: boolean; channel: DeleteRunChannel; actor?: OperatorActor } = {
      channel: "rest",
    },
  ): Promise<DeleteRunResult> {
    const owner = this.callerOwner();
    const force = options.force === true;
    const channel = options.channel;

    let meta;
    try {
      meta = await this.options.store.readRunMeta(owner, runId);
    } catch {
      return { ok: false, reason: `Run not found: ${runId}`, status: 404 };
    }

    const activeStatus =
      meta.status === "created" ||
      meta.status === "queued" ||
      meta.status === "running";
    if (activeStatus && !force) {
      return {
        ok: false,
        reason: `Run is ${meta.status} and cannot be deleted without force`,
        status: 409,
      };
    }

    if (activeStatus && force) {
      const settle = this.active.get(runId)?.done;
      const cancelled = await this.cancelRun(runId, FORCE_DELETE_CANCEL_REASON, options.actor);
      if (!cancelled.ok && cancelled.status !== 404) {
        return cancelled;
      }
      if (settle !== undefined) {
        try {
          await this.waitForPromise(settle, 30_000);
        } catch (err) {
          return {
            ok: false,
            reason: err instanceof Error ? err.message : String(err),
            status: 500,
          };
        }
      }
    }

    const a2aStore = this.a2aStore;
    if (a2aStore === undefined) {
      return {
        ok: false,
        reason: "A2A store is not available for delete_run",
        status: 500,
      };
    }

    try {
      await deleteRunEverywhere(this.options.store, owner, a2aStore, runId);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message.startsWith("Run not found:")) {
        return { ok: false, reason: message, status: 404 };
      }
      return { ok: false, reason: message, status: 500 };
    }

    log.child({ run_id: runId }).info("delete_run", "run deleted", {
      force,
      channel,
    });

    return { ok: true, runId };
  }

  async gcRuns(
    options: {
      execute?: boolean;
      channel?: GcRunsChannel;
    } & Pick<RunRetentionSweepOptions, "now" | "windows" | "env" | "artifactMaxBytes" | "bareCacheTtlMs"> = {},
  ): Promise<GcRunsResult> {
    const execute = options.execute === true;
    const channel = options.channel ?? "rest";

    let report: RetentionSweepReport;
    try {
      const artifacts = hostArtifactStore(this.options.store, this.options.artifacts);
      const inboundEvents = this.options.inboundEvents?.();
      report = await runRetentionSweep(this.options.store, this.a2aStore, {
        artifactOwner: this.options.entryOwner,
        ...(inboundEvents !== undefined ? { inboundEvents } : {}),
        ...(artifacts !== undefined ? { artifacts } : {}),
        execute,
        now: options.now,
        windows: options.windows,
        env: options.env,
        artifactMaxBytes: options.artifactMaxBytes,
        bareCacheTtlMs: options.bareCacheTtlMs,
      });
    } catch (err) {
      return {
        ok: false,
        reason: err instanceof Error ? err.message : String(err),
        status: 500,
      };
    }

    if (execute) {
      log.info("run_retention_sweep", "retention sweep executed", {
        channel,
        slimmed: report.slimmed,
        purged: report.purged,
        bareCachesEvicted: report.bareCachesEvicted,
      });
    }

    return { ok: true, ...report };
  }

  private async waitForPromise(
    promise: Promise<unknown>,
    timeoutMs: number,
  ): Promise<void> {
    await runEffect(
      Effect.raceFirst(
        Effect.promise(() =>
          promise.then(
            () => undefined,
            () => undefined,
          ),
        ),
        Effect.sleep(timeoutMs).pipe(
          Effect.andThen(
            Effect.fail(
              new Error(`Timed out waiting for run to settle after force cancel`),
            ),
          ),
        ),
      ),
    );
  }

  async startRunOnce(
    input: Parameters<RunManager["startRun"]>[0],
    submission: RunSubmission,
  ): Promise<StartRunOnceResult> {
    if (!submission.key.trim() || submission.key.length > 256 || !/^[a-f0-9]{64}$/.test(submission.requestHash)) {
      return { ok: false, status: 400, reason: "Submission requires a key and SHA-256 request hash" };
    }
    const inFlightKey = `${input.owner.id}\0${submission.key}`;
    const pending = this.submissionsInFlight.get(inFlightKey);
    if (pending) {
      if (pending.requestHash !== submission.requestHash) {
        return { ok: false, status: 409, reason: "Submission key was already used for different input" };
      }
      const result = await pending.result;
      return result.ok ? { ...result, reused: true } : result;
    }
    const result = this.startSubmittedRun(input, submission);
    this.submissionsInFlight.set(inFlightKey, { requestHash: submission.requestHash, result });
    try {
      return await result;
    } finally {
      this.submissionsInFlight.delete(inFlightKey);
    }
  }

  private async startSubmittedRun(
    input: Parameters<RunManager["startRun"]>[0],
    submission: RunSubmission,
  ): Promise<StartRunOnceResult> {
    const existing = await this.options.store.getRunBySubmission(input.owner, submission.key);
    if (existing) return existingSubmissionResult(existing, submission);
    try {
      const result = await this.startRun(input, submission);
      return result.ok ? { ok: true, runId: result.runId, reused: false, done: result.done } : result;
    } catch (error) {
      if (error instanceof RunSubmissionExistsError) return existingSubmissionResult(error.submission, submission);
      throw error;
    }
  }

  async startRun(
    input: StartTaskInput & {
      pipeline: string | InlinePipelineDefinition;
      task?: string | TaskFile;
      checkoutOverride?: string;
      dispatchKey?: string;
      skipGates?: boolean;
      gitSha?: string;
      ciPrUrl?: string;
      ciJobUrl?: string;
      /**
       * Absolute store-key project root from the wire (registered path or
       * seeded-mapped absolute). When set, persisted as run project_root;
       * Host boot / findProjectRoot are not used to override it.
       */
      projectRoot?: string;
      /** Attribution from auth only — never from request body/query. */
      callerId?: string | null;
      origin?: RunOrigin;
      skills?: SkillsPayload;
      owner: OwnerScope;
      /**
       * Start from a stored pipeline revision instead of the files: a hash, or a channel
       * resolved once here. Needs a pipeline path. The `latest` channel follows the files.
       */
      revision?: RevisionRef;
    },
    submission?: RunSubmission,
  ): Promise<StartRunResult> {
    // Starting a run is the run owner's work wherever it comes from (request, trigger, A2A, email).
    return this.asRunOwner(input.owner, async () => this.refusalFor(input.owner, await this.startRunAsOwner(input, submission)));
  }

  /**
   * A busy refusal as `owner` may see it: never another owner's run id, and no Host slot figures with
   * `host_maintenance` off. A caller quota's figures are the caller's own.
   */
  private async refusalFor(owner: OwnerScope, result: StartRunResult): Promise<StartRunResult> {
    if (result.ok || result.activeRunIds === undefined) return result;
    const { conflictingRunId, ...refusal } = result;
    refusal.activeRunIds = await ownRunIds(this.options.store, owner, result.activeRunIds);
    if (conflictingRunId !== undefined) {
      if ((await ownRunIds(this.options.store, owner, [conflictingRunId])).length > 0) {
        Object.assign(refusal, { conflictingRunId });
      } else {
        refusal.reason = "Checkout in use by another run";
      }
    }
    if (result.scope !== "caller" && isCapabilityDisabledByHost("host_maintenance")) {
      delete refusal.activeCount;
      delete refusal.maxConcurrent;
      if (result.code === "busy_capacity") {
        refusal.reason = result.scope === "project" ? "Project capacity full" : "Capacity full";
      }
    }
    return refusal;
  }

  /** Runs `fn` as work of the run's owner on the Host that serves the store, so another owner is held to its limits. */
  private asRunOwner<T>(owner: OwnerScope, fn: () => T): T {
    const hostOwner = catalogPolicy(this.options.store)?.hostOwner;
    return hostOwner === undefined ? runWithOwner(owner, fn) : runInHost(hostOwner, () => runWithOwner(owner, fn));
  }

  private async startRunAsOwner(
    input: Parameters<RunManager["startRun"]>[0],
    submission?: RunSubmission,
  ): Promise<StartRunResult> {
    const blocked = this.refuseNewWork();
    if (blocked) return blocked;
    const hostCwd = this.options.cwd ?? process.cwd();
    const wireRoot =
      typeof input.projectRoot === "string" && input.projectRoot.trim().length > 0
        ? normalizeProjectRoot(input.projectRoot)
        : undefined;
    // Wire root wins. Otherwise path pipelines may derive via findProjectRoot;
    // inline-only without projectRoot keeps Host projectRoot.
    const derivedProjectRoot =
      wireRoot ??
      (typeof input.pipeline === "string"
        ? (findProjectRoot(
            path.dirname(path.resolve(hostCwd, input.pipeline)),
          ) ?? this.projectRoot)
        : this.projectRoot);
    let cwd = wireRoot ?? hostCwd;
    let runRoot = derivedProjectRoot;
    // An owner other than the Host owner runs in a root it sees, never by default in the Host's project.
    const policy = catalogPolicy(this.options.store);
    if (policy && !policy.isHost(input.owner)) {
      const pipelineFile = typeof input.pipeline === "string" ? input.pipeline : undefined;
      const placed = await placeOwnerRun(this.options.store, policy, input.owner, hostCwd, wireRoot, pipelineFile);
      if (!placed.ok) return placed;
      runRoot = cwd = placed.root;
    }
    if (this.options.syncCatalog) await this.options.syncCatalog(input.owner, runRoot);

    if (input.dispatchKey) {
      if (!this.options.store.findRunByDispatchKey) throw new Error("Run store does not support durable dispatch");
      const existing = await runEffect(
        Effect.gen(function* () {
          const runStore = yield* RunStoreService;
          return yield* runStore.findRunByDispatchKey(input.owner, input.dispatchKey!);
        }).pipe(Effect.provide(runStoreFromInstance(this.options.store))),
      );
      if (existing) {
        const meta = await this.options.store.readRunMeta(input.owner, existing.runId);
        return { ok: true, runId: existing.runId, done: Promise.resolve({ ok: meta.status === "succeeded", outcome: meta.status === "succeeded" ? "succeeded" : "failed", runId: existing.runId, runDir: existing.workspaceDir, reason: "Recovered existing dispatch; execution was not restarted" }) };
      }
    }

    let resolved;
    try {
      resolved = resolveStartTaskInput(input, cwd);
    } catch (err) {
      return {
        ok: false,
        reason: err instanceof Error ? err.message : String(err),
        status: 400,
      };
    }

    if (policy && !policy.isHost(input.owner)) {
      const refused = outsideRunRoot(cwd, [
        typeof input.pipeline === "string" ? input.pipeline : undefined,
        resolved.kind === "path" ? resolved.taskPath : undefined,
      ]);
      if (refused) return refused;
    }

    let taskYaml: string;
    let label: string;
    try {
      if (resolved.kind === "path") {
        taskYaml = await readFile(resolved.taskPath, "utf8");
        label = resolved.taskPath;
      } else {
        taskYaml = resolved.taskYaml;
        label = "task.yaml";
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException | null)?.code === "ENOENT" && typeof input.task === "string") {
        return {
          ok: false,
          reason: `Task not found: ${path.basename(input.task)}`,
          status: 404,
          code: "task_not_found",
        };
      }
      return {
        ok: false,
        reason: err instanceof Error ? err.message : String(err),
        status: 400,
      };
    }

    let revision: StoredPipelineRevision | undefined;
    if (!followsLatest(input.revision)) {
      if (typeof input.pipeline !== "string") {
        return {
          ok: false,
          reason: "A revision or channel needs a pipeline path, not an inline pipeline",
          status: 400,
        };
      }
      const resolvedRevision = await resolvePipelineRevision({
        store: this.options.store,
        owner: input.owner,
        projectRoot: normalizeCatalogPath(runRoot ?? this.projectRoot),
        pipelineFile: path.resolve(cwd, input.pipeline),
        ref: input.revision!,
      });
      if (!resolvedRevision.ok) {
        return { ok: false, reason: resolvedRevision.reason, status: 404, code: resolvedRevision.code };
      }
      revision = resolvedRevision.revision;
    }

    return this.reserveAndStartPipeline(
      taskYaml,
      input.pipeline,
      `task file ${label}`,
      cwd,
      input.checkoutOverride,
      input.skipGates,
      {
        gitSha: input.gitSha,
        ciPrUrl: input.ciPrUrl,
        ciJobUrl: input.ciJobUrl,
      },
      runRoot,
      resolved.kind === "path" ? resolved.taskPath : undefined,
      submission,
      {
        callerId: input.callerId,
        skills: input.skills,
        dispatchKey: input.dispatchKey,
        origin: input.origin,
        owner: input.owner,
        ...(revision !== undefined ? { revision } : {}),
      },
    );
  }

  async rerun(
    runId: string,
    options: { owner: OwnerScope; pinned?: boolean; callerId?: string | null; origin?: RunOrigin },
  ): Promise<StartRunResult> {
    const owner = this.callerOwner();
    const blocked = this.refuseNewWork();
    if (blocked) return blocked;
    const cwd = this.options.cwd ?? process.cwd();

    let pipeline: string | InlinePipelineDefinition;
    let taskYaml: string;
    let rerunCwd = cwd;
    let rerunProjectRoot: string | undefined;
    let skipGates: boolean | undefined;
    let ciIdentity:
      | { gitSha?: string; ciPrUrl?: string; ciJobUrl?: string }
      | undefined;
    let pinned:
      | { ref: string; resolvedSha: string }
      | undefined;
    let rerunSkills: SkillsPayload = {};
    try {
      const meta = await this.options.store.readRunMeta(owner, runId);
      if (meta.pipeline_source === "inline") {
        const body = await this.options.store.readPipelineBody(owner, runId);
        if (body === null || body === "") {
          return {
            ok: false,
            reason: `Run ${runId} is missing pipeline_body; re-run of an inline pipeline requires the stored body.`,
            status: 400,
          };
        }
        try {
          pipeline = JSON.parse(body) as InlinePipelineDefinition;
        } catch {
          return {
            ok: false,
            reason: `Run ${runId} has invalid pipeline_body JSON`,
            status: 400,
          };
        }
      } else if (meta.pipeline_path) {
        pipeline = normalizeCatalogPath(meta.pipeline_path);
      } else {
        return {
          ok: false,
          reason: `Run ${runId} has neither pipeline_path nor pipeline_body; cannot re-run.`,
          status: 400,
        };
      }
      rerunCwd = meta.project_root
        ? normalizeCatalogPath(meta.project_root)
        : cwd;
      rerunProjectRoot = meta.project_root
        ? normalizeCatalogPath(meta.project_root)
        : undefined;
      taskYaml = await this.options.store.readTaskYaml(owner, runId);
      skipGates = meta.skip_gates;
      ciIdentity = {
        ...(meta.git_sha !== undefined ? { gitSha: meta.git_sha } : {}),
        ...(meta.ci_pr_url !== undefined ? { ciPrUrl: meta.ci_pr_url } : {}),
        ...(meta.ci_job_url !== undefined ? { ciJobUrl: meta.ci_job_url } : {}),
      };
      if (options?.pinned) {
        if (
          meta.resolved_sha === undefined ||
          meta.resolved_sha === "" ||
          meta.ref === undefined ||
          meta.ref === ""
        ) {
          return {
            ok: false,
            reason: `Run ${runId} has no resolved_sha/ref to pin`,
            status: 400,
            code: "pinned_sha_unavailable",
          };
        }
        pinned = { ref: meta.ref, resolvedSha: meta.resolved_sha };
      }
      const skillsLoad = await loadRunSkillsPayloadForRerun(
        this.options.store.getWorkspaceDir(runId),
        meta.run_manifest,
      );
      if (!skillsLoad.ok) {
        return {
          ok: false,
          reason: skillsLoad.reason,
          status: 400,
          code: skillsLoad.code,
        };
      }
      rerunSkills = skillsLoad.skills;
    } catch {
      return { ok: false, reason: `Run not found: ${runId}`, status: 404 };
    }

    // The same placement as a new run: the stored root and pipeline file are read only if this owner still may.
    const policy = catalogPolicy(this.options.store);
    if (policy && !policy.isHost(owner)) {
      const pipelineFile = typeof pipeline === "string" ? pipeline : undefined;
      const placed = await placeOwnerRun(this.options.store, policy, owner, cwd, rerunProjectRoot, pipelineFile);
      if (!placed.ok) return placed;
      const refused = outsideRunRoot(placed.root, [pipelineFile]);
      if (refused) return refused;
      rerunCwd = rerunProjectRoot = placed.root;
    }

    return this.refusalFor(options.owner, await this.reserveAndStartPipeline(
      taskYaml,
      pipeline,
      `run ${runId} task`,
      rerunCwd,
      undefined,
      skipGates,
      ciIdentity,
      rerunProjectRoot,
      undefined,
      undefined,
      {
        pinned,
        callerId: options.callerId,
        origin: options.origin,
        owner: options.owner,
        skills: rerunSkills,
      },
    ));
  }

  async retryStage(
    runId: string,
    stageId: string,
    options?: { awaitRoot?: boolean },
    actor?: OperatorActor,
  ): Promise<RetryStageResult> {
    const owner = this.callerOwner();
    if (await this.isNextEngine(owner, runId)) return this.nextEngine.retry(owner, runId, stageId, options?.awaitRoot !== false, actor);
    noteEngineShadowAction(runId, { type: "retry", stageId });
    const result = await this.retryStageInternal(owner, runId, stageId, options?.awaitRoot !== false, {
      ...(actor
        ? {
            beforeAttemptStart: (attempt: number) =>
              this.options.store.appendStageEvent(owner, runId, stageId, { event: "retry_requested", actor }, { attempt }),
          }
        : {}),
    });
    if (!result.ok) {
      dropEngineShadowAction(runId, "retry", stageId);
      finishEngineShadow(runId);
    }
    return result;
  }

  async resumeTimedOutStage(
    runId: string,
    stageId: string,
    options?: { source?: "explicit" | "auto" },
    actor?: OperatorActor,
  ): Promise<RetryStageResult> {
    const owner = this.callerOwner();
    if (await this.isNextEngine(owner, runId)) return this.nextEngine.resume(owner, runId, stageId, actor);
    const blocked = this.refuseNewWork();
    if (blocked) return blocked;
    noteEngineShadowAction(runId, { type: "resume", stageId });
    try {
      return await resumeTimedOutWait(
      {
        store: this.options.store,
        guard: this.resumeGuard,
        retryInFlight: this.retryInFlight,
        isRunActive: (id) => this.active.has(id),
        ensureResumeTracked: (id) => this.ensureResumeTracked(owner, id),
        removeInsertedResume: (id) => {
          this.removeActiveEntry(id, false);
        },
        startResume: (projectRoot) => {
          const runProjectRoot = projectRoot ?? this.projectRoot;
          return reconstructTimedOutAndContinue({
            owner,
            runId,
            stageId,
            agent: this.options.agent,
            store: this.options.store,
            hitl: this.hitl,
            executionMode: this.executionMode,
            cwd: runProjectRoot,
            maxActiveStagesPerRun: this.maxActiveStagesPerRun,
            factoryCwd: runProjectRoot,
            ...(this.stageProcessLauncher !== undefined
              ? { stageProcessLauncher: this.stageProcessLauncher }
              : {}),
            ...(this.options.operatorCatalog !== undefined
              ? { operatorCatalog: this.options.operatorCatalog }
              : {}),
            browser: this.browserSupport(),
            entryOwner: this.options.entryOwner,
            ...this.hostStageFields(owner),
            ...(actor ? { actor } : {}),
            abandoned: () => this.workGate.haltFor(runId)?.abandoned?.get(stageId),
          });
        },
        registerResumeUntrack: (id, done) => {
          this.registerResumeUntrack(id, done);
        },
      },
      owner,
      runId,
      stageId,
      options,
    );
    } finally {
      finishEngineShadow(runId);
    }
  }

  async recoverManualStage(
    runId: string,
    stageId: string,
    guidance?: string,
    options?: { awaitRoot?: boolean },
    actor?: OperatorActor,
  ): Promise<RetryStageResult> {
    const owner = this.callerOwner();
    return this.recoverManualStageInternal(
      owner,
      runId,
      stageId,
      guidance,
      options?.awaitRoot !== false,
      actor,
    );
  }

  async recoverManualStageUntilStop(
    runId: string,
    stageId: string,
    guidance?: string,
  ): Promise<
    | { ok: true; pipeline: PipelineRunResult }
    | Extract<RetryStageResult, { ok: false }>
  > {
    const owner = this.callerOwner();
    const retryKey = waitKey(runId, stageId);
    const retried = await this.recoverManualStageInternal(
      owner, runId,
      stageId,
      guidance,
      false,
    );
    if (!retried.ok) return retried;
    try {
      if (retried.done === undefined) {
        return {
          ok: false,
          reason: `Recovery orchestration did not start for run ${runId} stage ${stageId}`,
          status: 500,
        };
      }
      return { ok: true, pipeline: await retried.done };
    } finally {
      this.retryInFlight.delete(retryKey);
    }
  }

  private async recoverManualStageInternal(
    owner: OwnerScope,
    runId: string,
    stageId: string,
    guidance: string | undefined,
    awaitRoot: boolean,
    actor?: OperatorActor,
  ): Promise<RetryStageResult> {
    if (guidance !== undefined && guidance.trim().length > 4_000) {
      return {
        ok: false,
        reason: "Manual recovery guidance must be 4,000 characters or fewer",
        status: 400,
      };
    }
    if (await this.isNextEngine(owner, runId)) {
      return this.nextEngine.recover(owner, runId, stageId, "retry", guidance, actor);
    }
    const eligibility = await this.manualRecoveryEligibility(owner, runId, stageId);
    if (!eligibility.ok) return eligibility;
    return this.retryStageInternal(owner, runId, stageId, awaitRoot, {
      manualRecovery: true,
      beforeAttemptStart: async (attempt) => {
        await this.options.store.appendStageEvent(
          owner,
          runId,
          stageId,
          {
            event: "manual_recovery_requested",
            ...(actor ? { actor } : {}),
            ...(guidance !== undefined && guidance.trim() !== ""
              ? { guidance: guidance.trim() }
              : {}),
          },
          { attempt },
        );
      },
    });
  }

  async stopManualRecovery(
    runId: string,
    stageId: string,
    actor?: OperatorActor,
  ): Promise<StopManualRecoveryResult> {
    const owner = this.callerOwner();
    if (await this.isNextEngine(owner, runId)) {
      const stopped = await this.nextEngine.recover(owner, runId, stageId, "stop", undefined, actor);
      if (!stopped.ok) return stopped;
      return { ok: true, runId, stageId };
    }
    const eligibility = await this.manualRecoveryEligibility(owner, runId, stageId);
    if (!eligibility.ok) return eligibility;
    await this.options.store.appendStageEvent(
      owner,
      runId,
      stageId,
      { event: "manual_recovery_stopped", ...(actor ? { actor } : {}) },
      { attempt: eligibility.failedAttempt },
    );
    return { ok: true, runId, stageId };
  }

  async retryStageUntilStop(
    runId: string,
    stageId: string,
  ): Promise<
    | { ok: true; pipeline: PipelineRunResult }
    | Extract<RetryStageResult, { ok: false }>
  > {
    const owner = this.callerOwner();
    const retryKey = waitKey(runId, stageId);
    const retried = await this.retryStageInternal(owner, runId, stageId, false);
    if (!retried.ok) return retried;
    try {
      if (retried.done === undefined) {
        return {
          ok: false,
          reason: `Retry orchestration did not start for run ${runId} stage ${stageId}`,
          status: 500,
        };
      }
      const pipeline = await retried.done;
      return { ok: true, pipeline };
    } finally {
      this.retryInFlight.delete(retryKey);
    }
  }

  private async retryStageInternal(
    owner: OwnerScope,
    runId: string,
    stageId: string,
    awaitRoot: boolean,
    options?: {
      manualRecovery?: boolean;
      beforeAttemptStart?: (attempt: number) => Promise<void>;
    },
  ): Promise<RetryStageResult> {
    const blocked = this.refuseNewWork();
    if (blocked) return blocked;
    const retryKey = waitKey(runId, stageId);
    if (this.retryInFlight.has(retryKey)) {
      return {
        ok: false,
        reason: `Retry already in progress for run ${runId} stage ${stageId}`,
        status: 409,
        code: "retry_in_progress",
      };
    }
    this.retryInFlight.add(retryKey);

    if (
      options?.manualRecovery !== true &&
      await this.blocksGenericRetry(owner, runId, stageId)
    ) {
      this.retryInFlight.delete(retryKey);
      return {
        ok: false,
        reason: "Stage uses manual recovery; use the manual recovery action instead of retry",
        status: 409,
        code: "manual_recovery_required",
      };
    }

    try {
      let meta: RunMeta | undefined;
      let orchestrationConflict =
        this.active.has(runId) &&
        !this.attachedWaiting.has(waitKey(runId, stageId));
      if (!this.retryCoordinator.isActive(runId)) {
        const entry = this.active.get(runId);
        const pending = entry?.done;
        const generation = entry?.generation;
        if (
          orchestrationConflict &&
          pending !== undefined &&
          (await this.isStartRunWindingDown(owner, runId))
        ) {
          if (this.retryStartGate.claim(runId, stageId)) {
            await this.awaitStartRunWindDown(runId, pending, generation);
          } else {
            await this.retryStartGate.waitForCoordinatorOrOwnerRelease(runId);
          }
        } else if (!this.retryStartGate.claim(runId, stageId)) {
          await this.retryStartGate.waitForCoordinatorOrOwnerRelease(runId);
        }
        let detail;
        try {
          detail = await this.options.store.readRun(owner, runId);
          meta = await this.options.store.readRunMeta(owner, runId);
        } catch {
          this.retryInFlight.delete(retryKey);
          return { ok: false, reason: `Run not found: ${runId}`, status: 404 };
        }
        orchestrationConflict =
          this.active.has(runId) &&
          !this.attachedWaiting.has(waitKey(runId, stageId)) &&
          !this.retryCoordinator.isActive(runId);
        if (
          orchestrationConflict &&
          !(await this.isStartRunWindingDown(owner, runId))
        ) {
          const hasActiveStage = detail.stages.some(
            (stage) =>
              stage.status === "running" ||
              stage.status === "waiting_for_input",
          );
          if (!hasActiveStage) {
            orchestrationConflict = false;
          }
        }
      }
      if (meta === undefined) {
        try {
          meta = await this.options.store.readRunMeta(owner, runId);
        } catch {
          this.retryInFlight.delete(retryKey);
          return { ok: false, reason: `Run not found: ${runId}`, status: 404 };
        }
      }
      const result = await this.retryCoordinator.retryStage({
        schedulingHalt: () => this.workGate.ensureHalt(runId),
        owner,
        runId,
        stageId,
        store: this.options.store,
        agent: this.options.agent,
        cwd: meta.project_root ?? this.projectRoot,
        operatorCatalog: this.options.operatorCatalog,
        ...this.browserOption(),
        maxActiveStagesPerRun: this.maxActiveStagesPerRun,
        executionMode: this.executionMode,
        stageProcessLauncher: this.stageProcessLauncher,
        hitl: this.hitl,
        orchestrationConflict,
        tracking: this.retryTracking,
        awaitRoot,
        ...(options?.beforeAttemptStart !== undefined
          ? { beforeAttemptStart: options.beforeAttemptStart }
          : {}),
      });
      if (!result.ok || awaitRoot !== false) {
        this.retryInFlight.delete(retryKey);
      } else if (result.done !== undefined) {
        void result.done.finally(() => {
          this.retryInFlight.delete(retryKey);
        });
      } else {
        this.retryInFlight.delete(retryKey);
      }
      return result;
    } catch (err) {
      this.retryInFlight.delete(retryKey);
      throw err;
    } finally {
      this.retryStartGate.release(runId, stageId);
    }
  }

  private async isStartRunWindingDown(owner: OwnerScope, runId: string): Promise<boolean> {
    try {
      const detail = await this.options.store.readRun(owner, runId);
      const meta = await this.options.store.readRunMeta(owner, runId);
      let hasPending = false;
      for (const stage of detail.stages) {
        if (
          stage.status === "running" ||
          stage.status === "waiting_for_input"
        ) {
          return false;
        }
        if (stage.status === "pending") hasPending = true;
      }
      return (
        findUnhandledFailedStage(detail.stages, meta.pipeline_dag) !==
          undefined || !hasPending
      );
    } catch {
      return false;
    }
  }

  private async awaitStartRunWindDown(
    runId: string,
    pending: Promise<unknown>,
    generation: number | undefined,
  ): Promise<void> {
    let pendingError: unknown;
    const settled = pending.then(
      () => undefined,
      (err: unknown) => {
        pendingError = err;
      },
    );
    const timedOut = await this.raceRetryRootTimeout(settled);
    const after = this.active.get(runId);
    const leftGeneration =
      after === undefined || after.generation !== generation;
    if (pendingError !== undefined && !leftGeneration) {
      throw pendingError instanceof Error
        ? pendingError
        : new Error(String(pendingError));
    }
    if (timedOut && !leftGeneration) {
      return;
    }
  }

  private async raceRetryRootTimeout(
    promise: Promise<void>,
  ): Promise<boolean> {
    const ms = readRetryRootWaitTimeoutMs();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        promise.then(() => false),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(true), ms);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  private async manualRecoveryEligibility(
    owner: OwnerScope,
    runId: string,
    stageId: string,
  ): Promise<ManualRecoveryEligibility> {
    try {
      const eligibility = manualRecoveryEligibility(
        await readManualRecoveryState(this.options.store, owner, runId, stageId),
      );
      if (!eligibility.ok) {
        return {
          ...eligibility,
          reason:
            eligibility.reason === "Stage is not configured for manual recovery"
              ? `${eligibility.reason}: ${stageId}`
              : eligibility.reason === "Stage not found"
                ? `${eligibility.reason}: ${stageId}`
                : eligibility.reason,
        };
      }
      return eligibility;
    } catch {
      return { ok: false, reason: `Run not found: ${runId}`, status: 404 };
    }
  }

  private async blocksGenericRetry(
    owner: OwnerScope,
    runId: string,
    stageId: string,
  ): Promise<boolean> {
    try {
      return blocksGenericRetry(
        await readManualRecoveryState(this.options.store, owner, runId, stageId),
      );
    } catch {
      return false;
    }
  }

  /**
   * Deliver an operator answer for `(runId, stageId)` (KTD2 / KTD6).
   * Same-process: unparks the live yield loop. After restart: reconstructs
   * the stage session seam and continues that stage (KTD8).
   */
  async deliverAnswer(
    runId: string,
    stageId: string,
    opaqueAnswer: OpaqueAnswer,
    actor?: OperatorActor,
  ): Promise<DeliverAnswerResult> {
    const owner = this.callerOwner();
    if (await this.isNextEngine(owner, runId)) {
      const promptId =
        opaqueAnswer !== null &&
        typeof opaqueAnswer === "object" &&
        "promptId" in opaqueAnswer &&
        typeof opaqueAnswer.promptId === "string"
          ? opaqueAnswer.promptId
          : stageId;
      const answered = await this.nextEngine.answer(owner, runId, promptId, opaqueAnswer, actor);
      if (!answered.ok) {
        const status = answered.status === 400 || answered.status === 404 || answered.status === 409 || answered.status === 500
          ? answered.status
          : 500;
        return { ok: false, reason: answered.reason, status };
      }
      return { ok: true };
    }
    return await deliverOperatorAnswer(
      {
        store: this.options.store,
        hitl: this.hitl,
        guard: this.resumeGuard,
        executionMode: this.executionMode,
        ...(this.options.resumeAckMs !== undefined
          ? { resumeAckMs: this.options.resumeAckMs }
          : {}),
        isRunActive: (id) => this.active.has(id),
        ensureResumeTracked: (id) => this.ensureResumeTracked(owner, id),
        removeInsertedResume: (id) => {
          this.removeActiveEntry(id, false);
        },
        notifyGateClosed: (id, stage) => {
          this.notifyGateClosed(id, stage);
        },
        registerResumeUntrack: (id, done) => {
          this.registerResumeUntrack(id, done);
        },
        runsInWorker: () => this.stageRunsInWorker(owner, runId, stageId),
        resumeViaSubprocess: () =>
          this.resumeViaSubprocess(owner, runId, stageId, opaqueAnswer),
        reconstructAndContinue: () =>
          this.reconstructAndContinue(owner, runId, stageId, opaqueAnswer),
      },
      owner,
      runId,
      stageId,
      opaqueAnswer,
    );
  }

  /**
   * Resolve a feedback-loop wait_for_human decision after the scheduler has
   * exited waiting (host-down / HTTP / CLI). Persist-only resolve, then
   * resume orchestration for extend/continue.
   */
  async decideFeedbackLoop(
    runId: string,
    stageId: string,
    input: {
      decision: FeedbackLoopDecisionKind;
      loopId?: string;
      reason?: string;
    },
    actor?: OperatorActor,
  ): Promise<DecideFeedbackLoopResult> {
    const owner = this.callerOwner();
    if (await this.isNextEngine(owner, runId)) {
      const decided = await this.nextEngine.decideLoop(owner, runId, stageId, input.decision, input.reason, actor);
      if (!decided.ok) return decided;
      const effect = input.decision === "extend" ? "extended" : input.decision === "continue" ? "continued" : "abandoned";
      return { ok: true, effect, loopId: decided.loopId };
    }
    const resumeKey = waitKey(runId, stageId);
    if (!this.resumeGuard.claim(resumeKey)) {
      return {
        ok: false,
        reason: resumeInProgressReason(runId, stageId),
        status: 409,
      };
    }

    let detail;
    try {
      detail = await this.options.store.readRun(owner, runId);
    } catch {
      this.resumeGuard.release(resumeKey);
      return { ok: false, reason: `Run not found: ${runId}`, status: 404 };
    }

    const stageSnap = detail.stages.find((s) => s.stage_id === stageId);
    if (!stageSnap) {
      this.resumeGuard.release(resumeKey);
      return {
        ok: false,
        reason: `Stage not found: ${stageId}`,
        status: 404,
      };
    }

    const active = detail.active_feedback_loop;
    if (
      active === undefined ||
      active.state !== "waiting_for_human"
    ) {
      this.resumeGuard.release(resumeKey);
      return {
        ok: false,
        reason: "no feedback loop is waiting_for_human",
        status: 409,
      };
    }
    if (active.source_stage_id !== stageId) {
      this.resumeGuard.release(resumeKey);
      return {
        ok: false,
        reason: `stage "${stageId}" is not the feedback loop source (expected ${active.source_stage_id})`,
        status: 409,
      };
    }
    if (
      input.loopId !== undefined &&
      input.loopId !== active.loop_id
    ) {
      this.resumeGuard.release(resumeKey);
      return {
        ok: false,
        reason: `feedback loop not found: ${input.loopId}`,
        status: 404,
      };
    }
    if (stageSnap.status !== "waiting_for_input") {
      this.resumeGuard.release(resumeKey);
      return {
        ok: false,
        reason: `Stage is not waiting for input (status=${stageSnap.status})`,
        status: 409,
      };
    }

    const wasActive = this.active.has(runId);
    const tracked = await this.ensureResumeTracked(owner, runId);
    if (!tracked.ok) {
      this.resumeGuard.release(resumeKey);
      return {
        ok: false,
        reason: tracked.reason,
        status: 409,
      };
    }
    const insertedForResume = !wasActive;

    try {
      const decided = await resolveFeedbackLoopDecision({
        owner,
        store: this.options.store,
        runId,
        decision: input.decision,
        loopId: input.loopId ?? active.loop_id,
        reason: input.reason,
        ...(actor ? { actor } : {}),
      });
      if (!decided.ok) {
        if (insertedForResume) {
          this.removeActiveEntry(runId, false);
        }
        return { ok: false, reason: decided.reason, status: 409 };
      }

      if (decided.effect === "abandoned") {
        if (insertedForResume) {
          this.removeActiveEntry(runId, false);
        }
        finishEngineShadow(runId);
        return {
          ok: true,
          effect: "abandoned",
          loopId: decided.loop.loop_id,
        };
      }

      const { meta, task, loaded } = await loadRunContext(
        this.options.store,
        owner,
        runId,
        this.cwd,
      );
      const runProjectRoot = meta.project_root ?? this.projectRoot;
      const done = runPipelineDag({
        prepared: {
          task,
          loaded,
          run: {
            runId,
            workspaceDir: this.options.store.getWorkspaceDir(runId),
            owner,
          },
          agent: this.options.agent,
          store: this.options.store,
          cwd: runProjectRoot,
          projectRoot: runProjectRoot,
          checkoutRoot: meta.checkout_root,
          hitl: this.hitl,
          operatorCatalog: this.options.operatorCatalog,
          ...this.browserOption(),
          ...this.hostStageFields(owner),
        },
        maxActiveStagesPerRun: this.maxActiveStagesPerRun,
        executionMode: this.executionMode,
        stageProcessLauncher: this.stageProcessLauncher,
        schedulingHalt: this.workGate.ensureHalt(runId),
      });
      this.registerResumeUntrack(runId, done);
      const rest = await done;
      if (rest.outcome !== "waiting") finishEngineShadow(runId, rest.reason);
      if (rest.outcome === "failed") {
        return {
          ok: false,
          reason: rest.reason ?? "pipeline failed after feedback decision",
          status: 500,
        };
      }
      return {
        ok: true,
        effect: decided.effect === "extended" ? "extended" : "continued",
        loopId: decided.loop.loop_id,
      };
    } catch (err) {
      if (insertedForResume) {
        this.removeActiveEntry(runId, false);
      }
      return {
        ok: false,
        reason: err instanceof Error ? err.message : String(err),
        status: 500,
      };
    } finally {
      this.resumeGuard.release(resumeKey);
    }
  }

  private async stageRunsInWorker(owner: OwnerScope, runId: string, stageId: string): Promise<boolean> {
    if (this.executionMode !== "inprocess") return this.executionMode === "process";
    try {
      const meta = await this.options.store.readRunMeta(owner, runId);
      const projectRoot = meta.project_root ?? this.projectRoot;
      const { meta: runMeta, loaded } = await loadRunContext(
        this.options.store,
        owner,
        runId,
        projectRoot,
      );
      const stage = loaded.stages.find(
        (s) => s.id === definitionIdForInstance(runMeta.pipeline_dag, stageId),
      );
      if (stage === undefined) return false;
      return await stageRunsInWorker(this.executionMode, {
        stage,
        pipelineAgent: loaded.pipeline.agent,
        projectRoot,
      });
    } catch {
      return false;
    }
  }

  private async resumeViaSubprocess(
    owner: OwnerScope,
    runId: string,
    stageId: string,
    opaqueAnswer: OpaqueAnswer,
  ): Promise<{
    ok: boolean;
    reason?: string;
    verification?: "failed_retrying";
  }> {
    const store = this.options.store;
    const launcher = this.stageProcessLauncher;
    if (!launcher) {
      return { ok: false, reason: "stage process launcher is not configured" };
    }

    const latest = await store.getLatestStageExecution(owner, runId, stageId);
    const attempt = latest?.attempt ?? 1;
    const workspaceDir = store.getWorkspaceDir(runId);
    const sessionFilePath = resumeSessionFilePath(workspaceDir, stageId, attempt);
    const eventOptions = { attempt };

    try {
      const runMeta = await store.readRunMeta(owner, runId);
      const runProjectRoot = runMeta.project_root ?? this.projectRoot;
      const { meta, task, loaded } = await loadRunContext(
        store,
        owner,
        runId,
        runProjectRoot,
      );
      const stageBinding = stageBindingEnvFromRun({
        meta,
        task,
        runWorkspaceDir: workspaceDir,
        hostEnv: process.env,
      });
      const resumedStage = loaded.stages.find(
        (s) => s.id === definitionIdForInstance(meta.pipeline_dag, stageId),
      );
      let prep;
      try {
        prep = await prepareResumeAttemptHome({
          workspaceDir,
          stageId,
          attempt,
          secrets: resumedStage?.secrets,
          hostEnv: process.env,
          owner,
          logContext: { run_id: runId, stage_id: stageId },
        });
      } catch (err) {
        throw new Error(secretUnavailableMessage(err));
      }

      let browserEnv: Record<string, string> | undefined;
      try {
        if (resumedStage?.browser?.profile !== undefined) {
          await acquireStageProfile(
            this.browserSupport(),
            {
              scope: await runOwnerScope(this.browserSupport(), { runId }),
              profile: resumedStage.browser.profile,
              owner: { runId, stageId },
              isRunLive: createRunLiveness(store),
              halted: () => true,
            },
          ).then((outcome) => {
            if (outcome === "halted") {
              throw new Error(
                `browser profile "${resumedStage.browser?.profile}" is held by another run`,
              );
            }
          });
        }
        browserEnv = await resolveStageBrowserEnv(
          this.browserSupport(),
          {
            runId,
            stageId,
            scope: await runOwnerScope(this.browserSupport(), { runId }),
            runDir: workspaceDir,
            browser: resumedStage?.browser,
            attempt,
            humanLogin: isHumanLoginStage(
              meta.pipeline_dag,
              definitionIdForInstance(meta.pipeline_dag, stageId),
              resumedStage?.browser,
            ),
            resuming: true,
          },
        );
      } catch (err) {
        prep.cleanup();
        throw err;
      }

      const launchResult = await launcher
        .launch({
          runId,
          stageId,
          owner: ownerScope(meta.ownerScope),
          rootDir: runProjectRoot,
          factoryCwd: runProjectRoot,
          pipelineId: meta.pipeline_id,
          stage: resumedStage,
          workspaceDir,
          ...(browserEnv !== undefined ? { browserEnv } : {}),
          mode: "resume",
          resumeAnswer: opaqueAnswer,
          attempt,
          sessionFilePath,
          env: stageBinding.env,
          bindingKind: stageBinding.kind,
          grants: prep.grants,
          attemptHome: prep.attemptHome,
          ...(resumedStage !== undefined ? { model: resumedStage.model } : {}),
          ...(this.options.operatorCatalog !== undefined
            ? { operatorCatalog: this.options.operatorCatalog }
            : {}),
        })
        .finally(() => {
          prep.cleanup();
        });

      if (launchResult.type === "waiting") {
        return { ok: true };
      }
      await teardownStageBrowser(
        this.browserSupport(),
        {
          runId,
          runDir: workspaceDir,
          stageId,
          events: () => store.listStageEvents(owner, runId, stageId),
        },
      ).catch(() => undefined);

      if (launchResult.type === "failed") {
        const nextRepairAttempt = await this.scheduleRepairAfterVerifyFailure(
          owner, runId,
          stageId,
          meta.pipeline_dag,
        );
        if (nextRepairAttempt !== undefined) {
          await runEffect(
            Effect.gen(function* () {
              const runStore = yield* RunStoreService;
              yield* runStore.updateRunStatus(owner, runId, "running");
            }).pipe(Effect.provide(runStoreFromInstance(store))),
          );
          const repaired = await retryRun({
            prepared: {
              task,
              loaded,
              run: { runId, workspaceDir: store.getWorkspaceDir(runId), owner },
              agent: this.options.agent,
              store,
              cwd: meta.project_root ?? this.projectRoot,
              projectRoot: meta.project_root ?? this.projectRoot,
              checkoutRoot: meta.checkout_root,
              hitl: this.hitl,
              operatorCatalog: this.options.operatorCatalog,
              ...this.browserOption(),
              ...this.hostStageFields(owner),
            },
            retryRoots: new Map([[stageId, nextRepairAttempt]]),
            maxActiveStagesPerRun: this.maxActiveStagesPerRun,
            executionMode: this.executionMode,
            stageProcessLauncher: launcher,
            schedulingHalt: this.workGate.ensureHalt(runId),
          });
          if (repaired.outcome === "failed") {
            return { ok: false, reason: repaired.reason };
          }
          return { ok: true, verification: "failed_retrying" };
        }
        const abandonedReason = this.workGate.haltFor(runId)?.abandoned?.get(stageId)?.reason;
        const failureReason = abandonedReason ?? launchResult.reason;
        const recordedEvents = await store.listStageEvents(owner, runId, stageId, attempt).catch(() => []);
        if (!recordedEvents.some((event) => event.event === "failed")) {
          await store.appendStageEvent(
            owner,
            runId,
            stageId,
            {
              event: "failed",
              reason: failureReason,
              ...(launchResult.providerError !== undefined ? { provider_error: launchResult.providerError } : {}),
              ...(stopActor(this.workGate.haltFor(runId), stageId)
                ? { actor: stopActor(this.workGate.haltFor(runId), stageId) }
                : {}),
            },
            eventOptions,
          );
        }
        const siblings = (await store.readRun(owner, runId)).stages.some(
          (stage) =>
            stage.stage_id !== stageId &&
            (stage.status === "running" || stage.status === "waiting_for_input"),
        );
        if (abandonedReason !== undefined || siblings) {
          // Other stages are still running under their own scheduler: derive the run status from the stages and
          // leave their browsers alone. This stage's browser was torn down above.
          await syncRunStatusFromStages(store, owner, runId);
          return { ok: false, reason: failureReason };
        }
        await writeTerminalRunStatus(store, owner, runId, "failed");
        await teardownRunBrowsers(
          this.browserSupport(),
          {
            runId,
            runDir: workspaceDir,
            events: (stageId) => store.listStageEvents(owner, runId, stageId),
          },
        ).catch(() => undefined);
        return { ok: false, reason: failureReason };
      }

      let initialPrior: StageEnvelope | null = null;
      try {
        initialPrior = await store.readEnvelope(owner, runId, stageId);
      } catch {
        // downstream resume may read envelope from store
      }

      const rest = await resumeRun({
        prepared: {
          task,
          loaded,
          run: { runId, workspaceDir: store.getWorkspaceDir(runId), owner },
          agent: this.options.agent,
          store,
          cwd: meta.project_root ?? this.projectRoot,
          projectRoot: meta.project_root ?? this.projectRoot,
          checkoutRoot: meta.checkout_root,
          hitl: this.hitl,
          operatorCatalog: this.options.operatorCatalog,
          ...this.browserOption(),
          ...this.hostStageFields(owner),
        },
        maxActiveStagesPerRun: this.maxActiveStagesPerRun,
        resumeFromStageId: stageId,
        initialPrior,
        executionMode: this.executionMode,
        stageProcessLauncher: launcher,
        schedulingHalt: this.workGate.ensureHalt(runId),
      });
      if (rest.outcome === "failed") {
        return { ok: false, reason: rest.reason };
      }
      return { ok: true };
    } catch (err) {
      const reason =
        err instanceof Error
          ? err.message
          : `resume failed: ${String(err)}`;
      try {
        await store.appendStageEvent(
          owner,
          runId,
          stageId,
          {
            event: "failed",
            reason,
          },
          eventOptions,
        );
        await runEffect(
          Effect.gen(function* () {
            const runStore = yield* RunStoreService;
            yield* runStore.updateRunStatus(owner, runId, "failed");
          }).pipe(Effect.provide(runStoreFromInstance(store))),
        );
        await teardownRunBrowsers(
          this.browserSupport(),
          {
            runId,
            runDir: store.getWorkspaceDir(runId),
            events: (stageId) => store.listStageEvents(owner, runId, stageId),
          },
        ).catch(() => undefined);
      } catch {
        // ignore secondary failures
      }
      return { ok: false, reason };
    } finally {
      this.attachedWaiting.delete(`${runId}\0${stageId}`);
    }
  }

  /**
   * A resumed stage whose after-phase verification failed is repaired by the
   * same policy the scheduler applies to a first-launch failure. Returns the
   * freshly created attempt, or undefined when the failure is final.
   */
  private async scheduleRepairAfterVerifyFailure(
    owner: OwnerScope,
    runId: string,
    stageId: string,
    dag: RunPipelineDagSnapshot | undefined,
  ): Promise<number | undefined> {
    const store = this.options.store;
    const recovery = dag?.nodes.find((node) => node.id === stageId)?.recovery;
    if (recovery?.mode !== "repair") return undefined;
    const latest = await store.getLatestStageExecution(owner, runId, stageId);
    if (latest?.verification_outcome !== "failed") return undefined;
    const attempts = await store.countStageAttempts(owner, runId, stageId);
    if (attempts >= recovery.max_attempts) return undefined;
    return (await store.createStageExecution(owner, runId, stageId)).attempt;
  }

  private async reconstructAndContinue(
    owner: OwnerScope,
    runId: string,
    stageId: string,
    opaqueAnswer: OpaqueAnswer,
  ): Promise<{ ok: boolean; reason?: string }> {
    try {
      return await this.asRunOwner(owner, () => resumeReconstructAndContinue({
        owner,
        runId,
        stageId,
        opaqueAnswer,
        agent: this.options.agent,
        store: this.options.store,
        hitl: this.hitl,
        executionMode: this.executionMode,
        stageProcessLauncher: this.stageProcessLauncher,
        cwd: this.cwd,
        factoryCwd: this.projectRoot,
        maxActiveStagesPerRun: this.maxActiveStagesPerRun,
        operatorCatalog: this.options.operatorCatalog,
        ...(this.executionMode === "inprocess" ? { browser: this.browserSupport() } : {}),
        entryOwner: this.options.entryOwner,
      }));
    } finally {
      this.attachedWaiting.delete(`${runId}\0${stageId}`);
    }
  }

  private async reserveAndStartPipeline(
    taskYaml: string,
    pipeline: string | InlinePipelineDefinition,
    taskLabel: string,
    cwd: string,
    checkoutOverride: string | undefined,
    skipGates: boolean | undefined,
    ciIdentity:
      | {
          gitSha?: string;
          ciPrUrl?: string;
          ciJobUrl?: string;
        }
      | undefined,
    projectRoot: string | undefined,
    taskPath: string | undefined,
    submission: RunSubmission | undefined,
    options: {
      owner: OwnerScope;
      pinned?: { ref: string; resolvedSha: string };
      callerId?: string | null;
      skills?: SkillsPayload;
      dispatchKey?: string;
      origin?: RunOrigin;
      revision?: StoredPipelineRevision;
    },
  ): Promise<StartRunResult> {
    const pinned = options.pinned;
    const storedRevision = options.revision;
    const callerId = options.callerId;
    const skills = options.skills;
    const dispatchKey = options.dispatchKey;
    const origin = options.origin;
    const owner = options.owner;
    const persistence = pipelinePersistenceForStart(pipeline);
    if (!persistence.ok) {
      return {
        ok: false,
        reason: `Inline pipeline body is ${persistence.bytes} bytes; max is ${persistence.maxBytes}`,
        status: 400,
        code: INLINE_PIPELINE_TOO_LARGE,
      };
    }
    const skillsCheck = validateSkillsPayload(skills, {
      pipelineBytes: pipelineBodyBytes(persistence.fields),
    });
    if (!skillsCheck.ok) {
      return {
        ok: false,
        reason: skillsCheck.reason,
        status: 400,
        code: skillsCheck.code,
      };
    }
    const validatedSkills = skillsCheck.skills;
    const hasSkills = Object.keys(validatedSkills).length > 0;
    const resolvedProjectRoot = normalizeCatalogPath(
      projectRoot ?? this.projectRoot,
    );
    let task: TaskFile;
    let checkoutKey: string | undefined;
    let pathCheckoutRoot: string | undefined;
    let binding: WorkspaceBinding;
    let pipelineId: string;
    let pipelineDag: ReturnType<typeof buildPipelineDagSnapshotFromLoaded>;
    let pipelinePath: string | undefined;
    let loadedPipeline!: LoadedPipeline;
    let toolchainChecks: import("../preflight/toolchain.js").ToolchainCheck[] =
      [];
    try {
      const loadedTask = loadTaskFromYamlOutcome(taskYaml, taskLabel);
      if (!loadedTask.ok) {
        const issue = loadedTask.issues[0];
        return {
          ok: false,
          reason: issue?.message ?? "Invalid task",
          status: 400,
          ...(issue?.code !== undefined
            ? { code: issue.code as StartFailureCode }
            : {}),
        };
      }
      task = loadedTask.value;
      const bindingOutcome = resolveWorkspaceBinding(task, { checkoutOverride });
      if (!bindingOutcome.ok) {
        const issue = bindingOutcome.issues[0];
        return {
          ok: false,
          reason: issue?.message ?? "Invalid workspace binding",
          status: 400,
          ...(issue?.code !== undefined
            ? { code: issue.code as StartFailureCode }
            : {}),
        };
      }
      binding = bindingOutcome.value;
      if (binding.kind === "checkout") {
        pathCheckoutRoot = await resolveAndValidateCheckout(
          task,
          checkoutOverride,
          cwd,
          checkoutPermit(this.options.store, owner),
        );
        checkoutKey =
          pathCheckoutRoot !== undefined
            ? await toCheckoutLeaseKey(pathCheckoutRoot)
            : undefined;
      }

      const loadResult: Awaited<ReturnType<typeof loadPipelineValidated>> = storedRevision
        ? { ok: true, loaded: storedRevision.loaded, findings: [] }
        : await loadPipelineValidated(pipeline, {
            cwd,
            projectRoot: resolvedProjectRoot,
            validateStages: true,
            owner,
            ...(this.options.memories !== undefined ? { memories: this.options.memories } : {}),
          });
      if (!loadResult.ok) {
        throw new PipelineValidationError(
          buildValidationResult("pipeline", loadResult.findings, false),
        );
      }
      loadedPipeline = loadResult.loaded;
      const pairing = checkTaskEntryInput(task, loadResult.loaded, {
        cwd,
        taskPath,
        checkoutOverride,
      });
      if (pairing.some((finding) => finding.severity === "error")) {
        throw new PipelineValidationError(
          buildValidationResult("pipeline", pairing, false),
        );
      }
      pipelineId = loadResult.loaded.pipeline.id;
      pipelineDag = buildPipelineDagSnapshotFromLoaded(loadResult.loaded);
      // A stored revision's loaded pipeline carries its catalog entry, not the file's path.
      pipelinePath =
        typeof pipeline === "string"
          ? normalizeCatalogPath(
              storedRevision ? path.resolve(cwd, pipeline) : loadResult.loaded.pipelinePath,
            )
          : undefined;
      try {
        const pipelineAgent = asAgentBackendId(loadResult.loaded.pipeline.agent);
        assertClaudeNotRoot({ backendId: pipelineAgent });
        for (const stage of loadResult.loaded.stages) {
          assertClaudeNotRoot({
            backendId: asAgentBackendId(stage.agent) ?? pipelineAgent,
          });
        }
      } catch (err) {
        if (err instanceof ClaudeRootError) {
          return { ok: false, reason: err.message, status: 400, code: err.code };
        }
        throw err;
      }

      const preflightExit = await runStartPreflight(
        loadResult.loaded,
        resolvedProjectRoot,
        owner,
      );
      if (Exit.isSuccess(preflightExit)) {
        toolchainChecks = preflightExit.value.toolchain.checks;
      } else {
        const squashed = Cause.squash(preflightExit.cause);
        if (squashed instanceof PipelinePreflightError) {
          return {
            ok: false,
            reason: squashed.message,
            status: 400,
            code: squashed.code as StartFailureCode,
            // Only the channel check reports it.
            ...(squashed.code === "capability_disabled" ? { capability: "channel_connections" } : {}),
          };
        }
        if (squashed instanceof Error) {
          return {
            ok: false,
            reason: squashed.message,
            status: 400,
          };
        }
        return {
          ok: false,
          reason: String(squashed),
          status: 400,
        };
      }
    } catch (err) {
      if (err instanceof PipelineValidationError) throw err;
      if (err instanceof PipelinePreflightError) {
        return {
          ok: false,
          reason: err.message,
          status: 400,
          code: err.code as StartFailureCode,
        };
      }
      return {
        ok: false,
        reason: err instanceof Error ? err.message : String(err),
        status: 400,
      };
    }

    const diskGate = await this.checkDiskFloorAdmission();
    if (diskGate !== undefined) return diskGate;

    const admitted = this.tryAdmitOrEnqueue(
      checkoutKey,
      resolvedProjectRoot,
      callerId,
    );
    if (admitted.action === "reject") return admitted.failure;

    if (admitted.action === "enqueue") {
      const runId = newRunId();
      const gitIdentity = resolveEffectiveGitIdentity(
        process.env,
        task.git_identity,
      );
      const createdAt = new Date().toISOString();
      const auth = getRequestAuth();
      const surface = auth?.surface ?? "cli";
      const secretNames = loadedPipeline.stages.flatMap((s) =>
        (s.secrets ?? []).map((d) => d.name),
      );
      const namedSecrets = collectDeclaredSecretValues(secretNames).filter(
        (s) => shouldRegisterValue(s.value),
      );
      if (namedSecrets.length > 0) {
        registerNamedSecrets(namedSecrets);
      }
      const runManifest = buildInitialRunManifest({
        runId,
        createdAt,
        callerId: callerId ?? null,
        surface,
        binding: bindingFromFields({}),
        pipelineSource: persistence.fields.pipelineSource,
        pipelinePath,
        pipelineBody: persistence.fields.pipelineBody ?? null,
        taskYaml,
        taskPath: taskPath
          ? normalizeCatalogPath(path.resolve(cwd, taskPath))
          : undefined,
        skills: hasSkills ? validatedSkills : undefined,
        stages: loadedPipeline.stages,
        toolchain: toolchainChecks,
        namedSecrets,
      });
      const revisionPin =
        storedRevision !== undefined
          ? { hash: storedRevision.hash, dag: storedRevision.dag }
          : await runEffect(
              Effect.tryPromise({
                try: () =>
                  pinRunRevision({
                    store: this.options.store,
                    owner,
                    projectRoot: resolvedProjectRoot,
                    pipeline,
                    pipelineFile: pipelinePath,
                  }),
                catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
              }),
            );
      const created = await runEffect(
        Effect.gen(function* () {
          const store = yield* RunStoreService;
          return yield* store.createRun({
            dispatchKey,
            submission,
            runId,
            pipelineId,
            taskYaml,
            taskId: task.id,
            pipelineDag: revisionPin?.dag ?? pipelineDag,
            catalogRevision: revisionPin?.hash ?? null,
            pipelinePath,
            taskPath: taskPath
              ? normalizeCatalogPath(path.resolve(cwd, taskPath))
              : undefined,
            projectRoot: resolvedProjectRoot,
            gitSha: ciIdentity?.gitSha,
            ciPrUrl: ciIdentity?.ciPrUrl,
            ciJobUrl: ciIdentity?.ciJobUrl,
            gitAuthorName: gitIdentity.name,
            gitAuthorEmail: gitIdentity.email,
            status: "queued",
            pipelineSource: persistence.fields.pipelineSource,
            ...(persistence.fields.pipelineBody !== undefined
              ? { pipelineBody: persistence.fields.pipelineBody }
              : {}),
            ...(callerId !== undefined && callerId !== null
              ? { callerId }
              : {}),
            ...(origin !== undefined ? { origin } : {}),
            runManifest,
            skipGates,
            owner,
          });
        }).pipe(Effect.provide(runStoreFromInstance(this.options.store))),
      );
      if (created.created === false) {
        const existing = await this.options.store.readRunMeta(owner, created.runId);
        return { ok: true, runId: created.runId, done: Promise.resolve({ ok: existing.status === "succeeded", outcome: existing.status === "succeeded" ? "succeeded" : "failed", runId: created.runId, runDir: created.workspaceDir, reason: "Recovered existing dispatch; execution was not restarted" }) };
      }
      if (hasSkills) {
        await materializeRunSkills(created.workspaceDir, validatedSkills);
      }
      const meta = await this.options.store.readRunMeta(owner, created.runId);
      this.pendingQueuedStarts.set(created.runId, {
        taskYaml,
        pipeline,
        taskLabel,
        cwd,
        projectRoot: resolvedProjectRoot,
        checkoutOverride,
        skipGates,
        ciIdentity,
        taskPath,
        submission,
        pinned,
        pathCheckoutRoot,
        binding,
        checkoutKey,
        callerId,
        ...(hasSkills ? { skills: validatedSkills } : {}),
      });
      const queuePosition = await this.enqueueQueued(owner, {
        runId: created.runId,
        projectRoot: resolvedProjectRoot,
        createdAt: meta.created_at,
        callerId: callerId ?? meta.caller_id ?? null,
      });
      const done = this.queuedDone.ensure(created.runId);
      return {
        ok: true,
        runId: created.runId,
        done,
        queued: true,
        queuePosition,
        ...(admitted.reason === "caller_quota"
          ? { queuedCode: "busy_caller_quota" as const }
          : {}),
      };
    }

    const runId = newRunId();
    let rollback: () => Promise<void> = async () => {};
    try {
      const { materialized, rollback: linkRollback } =
        await materializeWorkspaceBinding({
          runId,
          task,
          binding,
          checkoutRoot: pathCheckoutRoot,
          pinned,
        });
      rollback = linkRollback;

      const schedulingHalt = this.workGate.ensureHalt(materialized.runId);
      const started = await startPipeline({
        dispatchKey,
        submission,
        ...this.browserOption(),
        ...this.hostStageFields(owner),
        agent: this.options.agent,
        store: this.options.store,
        taskYaml,
        taskPath,
        pipeline,
        cwd,
        projectRoot: resolvedProjectRoot,
        checkoutOverride,
        runId: materialized.runId,
        checkoutRoot: materialized.checkoutRoot,
        repository: materialized.repository,
        ref: materialized.ref,
        resolvedSha: materialized.resolvedSha,
        runBranch: materialized.runBranch,
        gitSha: ciIdentity?.gitSha,
        ciPrUrl: ciIdentity?.ciPrUrl,
        ciJobUrl: ciIdentity?.ciJobUrl,
        hitl: this.hitl,
        maxActiveStagesPerRun: this.maxActiveStagesPerRun,
        executionMode: this.executionMode,
        stageProcessLauncher: this.stageProcessLauncher,
        operatorCatalog: this.options.operatorCatalog,
        skipGates,
        schedulingHalt,
        functionRouteInvoker: this.options.functionRouteInvoker,
        nextEngine: this.nextEngine,
        ...(this.options.engine !== undefined ? { engine: this.options.engine } : {}),
        callerId,
        ...(origin !== undefined ? { origin } : {}),
        ...(hasSkills ? { skills: validatedSkills } : {}),
        owner,
        ...(storedRevision !== undefined ? { revision: storedRevision } : {}),
      });
      if (started.created === false) this.clearReservation(admitted.provisionalId);
      else this.track(admitted.provisionalId, started.runId, started.done);
      return { ok: true, runId: started.runId, done: started.done };
    } catch (err) {
      await rollback().catch(() => undefined);
      this.clearReservation(admitted.provisionalId);
      if (err instanceof InlinePipelineTooLargeError) {
        return {
          ok: false,
          reason: err.message,
          status: 400,
          code: err.code,
        };
      }
      if (err instanceof PipelinePreflightError) {
        return {
          ok: false,
          reason: err.message,
          status: 400,
          code: err.code as StartFailureCode,
        };
      }
      if (err instanceof PipelineValidationError || err instanceof RunSubmissionExistsError) {
        throw err;
      }
      if (err instanceof StartLinkError) {
        return {
          ok: false,
          reason: err.message,
          status: err.status,
          code: err.code,
          ...(err.stderr !== undefined ? { stderr: err.stderr } : {}),
        };
      }
      return {
        ok: false,
        reason: err instanceof Error ? err.message : String(err),
        status: 500,
      };
    }
  }

  private busyFailure(
    code: BusyCode,
    extras?: {
      conflictingRunId?: string;
      conflictingCheckout?: string;
      scope?: "global" | "project" | "caller";
      project_root?: string;
      caller_id?: string;
      activeCount?: number;
      maxConcurrent?: number;
    },
  ): Extract<StartRunResult, { ok: false }> {
    const activeRunIds = this.getActiveRunIds();
    const scope = extras?.scope ?? (code === "busy_caller_quota" ? "caller" : "global");
    const activeCount = extras?.activeCount ?? this.active.size;
    const maxConcurrent = extras?.maxConcurrent ?? this.maxConcurrent;
    const reason =
      code === "busy_caller_quota"
        ? `Caller quota full: ${activeCount}/${maxConcurrent} active runs for caller ${extras?.caller_id ?? "unknown"}`
        : code === "busy_capacity"
          ? scope === "project"
            ? `Project capacity full: ${activeCount}/${maxConcurrent} active runs for ${extras?.project_root ?? "project"}`
            : this.active.size >= this.maxConcurrent &&
                this.queuedIds.size >= this.maxQueued &&
                this.maxQueued > 0
              ? `Admission queue full: ${this.queuedIds.size}/${this.maxQueued} queued runs`
              : `Capacity full: ${this.active.size}/${this.maxConcurrent} active runs`
          : `Checkout in use by run ${extras?.conflictingRunId ?? "unknown"}`;
    return {
      ok: false,
      reason,
      status: 409,
      code,
      activeCount,
      maxConcurrent,
      activeRunIds,
      scope,
      ...(extras?.project_root !== undefined
        ? { project_root: extras.project_root }
        : {}),
      ...(extras?.caller_id !== undefined ? { caller_id: extras.caller_id } : {}),
      ...(extras?.conflictingRunId !== undefined
        ? { conflictingRunId: extras.conflictingRunId }
        : {}),
      ...(extras?.conflictingCheckout !== undefined
        ? { conflictingCheckout: extras.conflictingCheckout }
        : {}),
    };
  }

  private insufficientDiskFailure(
    freeBytes: number,
    minFreeBytes: number,
  ): Extract<StartRunResult, { ok: false }> {
    return {
      ok: false,
      reason: `Insufficient free disk: ${freeBytes} bytes free, floor ${minFreeBytes} bytes`,
      status: 409,
      code: "insufficient_disk",
      freeBytes,
      minFreeBytes,
    };
  }

  private async checkDiskFloorAdmission(): Promise<
    Extract<StartRunResult, { ok: false }> | undefined
  > {
    const raw = process.env.STAGEFLOW_MIN_FREE_DISK_BYTES;
    if (raw === undefined || raw.trim() === "") {
      return undefined;
    }
    try {
      const readFree =
        this.options.freeSpaceReader ?? readFilesystemSize;
      const size = await readFree(globalStageflowHome());
      const minFreeBytes = resolveMinFreeDiskFloor(raw, size.totalBytes);
      if (minFreeBytes === 0) {
        return undefined;
      }
      if (size.freeBytes < minFreeBytes) {
        return this.insufficientDiskFailure(size.freeBytes, minFreeBytes);
      }
      return undefined;
    } catch (err) {
      if (resolveMinFreeDiskFloor(raw, 0) === 0 && !raw.trim().endsWith("%")) {
        return undefined;
      }
      return {
        ok: false,
        reason: `Disk free-space check failed: ${
          err instanceof Error ? err.message : String(err)
        }`,
        status: 503,
        code: "disk_check_failed",
      };
    }
  }

  private async isProjectRootAvailable(projectRoot: string): Promise<boolean> {
    const provider = this.options.knownWritableProjectRoots;
    if (provider !== undefined) {
      const roots = [...(await provider())].map((r) => normalizeCatalogPath(r));
      const normalized = normalizeCatalogPath(projectRoot);
      return roots.includes(normalized);
    }
    try {
      await access(projectRoot, constants.W_OK);
      return true;
    } catch {
      return false;
    }
  }

  private tryAdmitOrEnqueue(
    checkoutKey: string | undefined,
    projectRoot: string = this.projectRoot,
    callerId?: string | null,
  ):
    | { action: "reserve"; provisionalId: string }
    | { action: "enqueue"; reason: "capacity" | "caller_quota" }
    | { action: "reject"; failure: Extract<StartRunResult, { ok: false }> } {
    const normalizedRoot = normalizeCatalogPath(projectRoot);
    const holder =
      checkoutKey !== undefined ? this.checkoutLeases.get(checkoutKey) : undefined;
    const quota = this.callerQuotaLimit(callerId);
    const decision = decideAdmission({
      ...(checkoutKey !== undefined
        ? {
            checkout: {
              key: checkoutKey,
              heldBy: holder,
              heldByProvisional:
                holder !== undefined && this.provisionalIds.has(holder),
            },
          }
        : {}),
      projectRoot: normalizedRoot,
      callerId,
      activeTotal: this.active.size,
      activeForProject:
        this.maxConcurrentPerProject !== undefined
          ? this.countActiveForProject(normalizedRoot)
          : 0,
      activeForCaller:
        callerId !== undefined && callerId !== null
          ? this.countActiveForCaller(callerId)
          : 0,
      queued: this.queuedIds.size,
      limits: {
        maxConcurrent: this.maxConcurrent,
        ...(this.maxConcurrentPerProject !== undefined
          ? { maxConcurrentPerProject: this.maxConcurrentPerProject }
          : {}),
        ...(quota !== undefined ? { callerQuota: quota } : {}),
        maxQueued: this.maxQueued,
      },
    });
    if (decision.action === "reject") {
      return {
        action: "reject",
        failure: this.busyFailure(decision.code, decision.extras),
      };
    }
    if (decision.action === "enqueue") return decision;

    const provisionalId = randomUUID();
    this.provisionalIds.add(provisionalId);
    this.active.set(provisionalId, {
      checkoutKey,
      projectRoot: normalizedRoot,
      callerId: callerId ?? null,
      generation: ++this.trackingGeneration,
    });
    if (checkoutKey !== undefined) {
      this.checkoutLeases.set(checkoutKey, provisionalId);
    }
    return { action: "reserve", provisionalId };
  }

  private async enqueueQueued(owner: OwnerScope, entry: QueueEntry): Promise<number> {
    this.queuedIds.add(entry.runId);
    const { position } = await this.runQueue.enqueue(owner, entry);
    return position;
  }

  private async releaseClaim(
    claim: ClaimedEntry,
    outcome: ReleaseOutcome,
  ): Promise<void> {
    if (outcome === "requeue_front") this.queuedIds.add(claim.entry.runId);
    await this.runQueue.release(claim.leaseId, outcome);
  }

  private tryReserve(
    checkoutKey: string | undefined,
    projectRoot: string = this.projectRoot,
    callerId?: string | null,
  ):
    | { ok: true; provisionalId: string }
    | { ok: false; failure: Extract<StartRunResult, { ok: false }> } {
    const admitted = this.tryAdmitOrEnqueue(checkoutKey, projectRoot, callerId);
    if (admitted.action === "reserve") {
      return { ok: true, provisionalId: admitted.provisionalId };
    }
    if (admitted.action === "enqueue") {
      if (admitted.reason === "caller_quota") {
        const quota = this.callerQuotaLimit(callerId) ?? 0;
        return {
          ok: false,
          failure: this.busyFailure("busy_caller_quota", {
            scope: "caller",
            caller_id: callerId ?? undefined,
            activeCount:
              callerId !== undefined && callerId !== null
                ? this.countActiveForCaller(callerId)
                : 0,
            maxConcurrent: quota,
          }),
        };
      }
      return { ok: false, failure: this.busyFailure("busy_capacity") };
    }
    return { ok: false, failure: admitted.failure };
  }

  private async drainAdmissionQueue(): Promise<void> {
    if (!this.workGate.acceptingWork) return;
    if (this.admissionDrainInFlight) return;
    this.admissionDrainInFlight = true;
    try {
      const blockedRoots = new Set<string>();
      const blockedCallers = new Set<string>();
      while (this.workGate.acceptingWork && this.active.size < this.maxConcurrent) {
        const next = await this.runQueue.claim({
          holderId: this.queueHolderId,
          leaseMs: QUEUE_CLAIM_LEASE_MS,
          skip: { projectRoots: blockedRoots, callerIds: blockedCallers },
        });
        if (next === undefined) break;
        this.queuedIds.delete(next.entry.runId);
        let outcome: Awaited<ReturnType<RunManager["startDequeuedAdmission"]>>;
        try {
          // The drain runs in whatever work freed the slot; the queued run starts as its own owner's.
          outcome = await this.asRunOwner(next.owner, () => this.startDequeuedAdmission(next, blockedCallers));
        } catch (err) {
          await this.releaseClaim(next, "removed");
          throw err;
        }
        await this.releaseClaim(
          next,
          outcome === "started" || outcome === "cancelled"
            ? outcome === "started"
              ? "started"
              : "removed"
            : "requeue_front",
        );
        if (outcome === "checkout_busy") {
          blockedRoots.add(next.entry.projectRoot);
          continue;
        }
        if (outcome === "project_capacity_busy") {
          blockedRoots.add(next.entry.projectRoot);
          continue;
        }
        if (outcome === "caller_quota_busy") {
          continue;
        }
        if (outcome === "capacity_busy") {
          break;
        }
      }
    } finally {
      this.admissionDrainInFlight = false;
    }
  }

  private async startDequeuedAdmission(
    next: ClaimedEntry,
    blockedCallers: Set<string>,
  ): Promise<
    | "started"
    | "checkout_busy"
    | "project_capacity_busy"
    | "caller_quota_busy"
    | "capacity_busy"
    | "cancelled"
  > {
    const { owner } = next;
    if (!this.workGate.acceptingWork) {
      return "capacity_busy";
    }
    const { runId } = next.entry;
    let meta;
    try {
      meta = await this.options.store.readRunMeta(owner, runId);
    } catch {
      this.pendingQueuedStarts.delete(runId);
      return "cancelled";
    }
    if (meta.status !== "queued") {
      this.pendingQueuedStarts.delete(runId);
      return "cancelled";
    }

    if (!(await this.isProjectRootAvailable(next.entry.projectRoot))) {
      await this.cancelRun(runId, PROJECT_ROOT_UNAVAILABLE_REASON);
      return "cancelled";
    }

    const diskGate = await this.checkDiskFloorAdmission();
    if (diskGate !== undefined) {
      await this.cancelRun(runId, INSUFFICIENT_DISK_CANCEL_REASON);
      return "cancelled";
    }

    const pending = this.pendingQueuedStarts.get(runId);
    let taskYaml: string;
    let task: TaskFile;
    let binding: WorkspaceBinding;
    let pathCheckoutRoot: string | undefined;
    let checkoutKey: string | undefined;
    let pipeline: string | InlinePipelineDefinition;
    let cwd: string;
    let projectRoot: string;
    let checkoutOverride: string | undefined;
    let skipGates: boolean | undefined;
    let ciIdentity: PendingQueuedStart["ciIdentity"];
    let taskPath: string | undefined;
    let submission: RunSubmission | undefined;
    let pinned: PendingQueuedStart["pinned"];
    let callerId: string | null | undefined =
      pending?.callerId ?? meta.caller_id ?? null;
    let skills: SkillsPayload | undefined = pending?.skills;

    if (
      callerId !== undefined &&
      callerId !== null &&
      blockedCallers.has(callerId.toLowerCase())
    ) {
      next.entry.callerId = next.entry.callerId ?? callerId;
      return "caller_quota_busy";
    }

    try {
      if (pending !== undefined) {
        taskYaml = pending.taskYaml;
        binding = pending.binding;
        pathCheckoutRoot = pending.pathCheckoutRoot;
        checkoutKey = pending.checkoutKey;
        pipeline = pending.pipeline;
        cwd = pending.cwd;
        projectRoot = pending.projectRoot;
        checkoutOverride = pending.checkoutOverride;
        skipGates = pending.skipGates;
        ciIdentity = pending.ciIdentity;
        taskPath = pending.taskPath;
        submission = pending.submission;
        pinned = pending.pinned;
        callerId = pending.callerId ?? meta.caller_id ?? null;
        const loadedTask = loadTaskFromYamlOutcome(taskYaml, pending.taskLabel);
        if (!loadedTask.ok) {
          await this.cancelRun(runId,
            loadedTask.issues[0]?.message ?? "Invalid task",
          );
          return "cancelled";
        }
        task = loadedTask.value;
      } else {
        taskYaml = await this.options.store.readTaskYaml(owner, runId);
        const loadedTask = loadTaskFromYamlOutcome(
          taskYaml,
          `run ${runId} task`,
        );
        if (!loadedTask.ok) {
          await this.cancelRun(runId,
            loadedTask.issues[0]?.message ?? "Invalid task",
          );
          return "cancelled";
        }
        task = loadedTask.value;
        const bindingOutcome = resolveWorkspaceBinding(task, {});
        if (!bindingOutcome.ok) {
          await this.cancelRun(runId,
            bindingOutcome.issues[0]?.message ?? "Invalid workspace binding",
          );
          return "cancelled";
        }
        binding = bindingOutcome.value;
        cwd = meta.project_root ?? this.cwd;
        projectRoot = normalizeCatalogPath(meta.project_root ?? this.projectRoot);
        if (binding.kind === "checkout") {
          pathCheckoutRoot = await resolveAndValidateCheckout(task, undefined, cwd, checkoutPermit(this.options.store, owner));
          checkoutKey =
            pathCheckoutRoot !== undefined
              ? await toCheckoutLeaseKey(pathCheckoutRoot)
              : undefined;
        }
        if (meta.pipeline_source === "inline") {
          const body = await this.options.store.readPipelineBody(owner, runId);
          if (body === null || body === "") {
            await this.cancelRun(runId, "pipeline_body unavailable after restart");
            return "cancelled";
          }
          try {
            pipeline = JSON.parse(body) as InlinePipelineDefinition;
          } catch {
            await this.cancelRun(runId, "pipeline_body invalid after restart");
            return "cancelled";
          }
        } else if (meta.pipeline_path) {
          pipeline = normalizeCatalogPath(meta.pipeline_path);
        } else {
          await this.cancelRun(runId, "pipeline_path unavailable after restart");
          return "cancelled";
        }
        taskPath = meta.task_path;
        skipGates = meta.skip_gates;
        ciIdentity = {
          gitSha: meta.git_sha,
          ciPrUrl: meta.ci_pr_url,
          ciJobUrl: meta.ci_job_url,
        };
      }
    } catch (err) {
      await this.cancelRun(runId,
        err instanceof Error ? err.message : String(err),
      );
      return "cancelled";
    }

    const reserved = this.tryReserve(checkoutKey, projectRoot, callerId);
    if (!reserved.ok) {
      if (reserved.failure.code === "busy_checkout") {
        return "checkout_busy";
      }
      if (
        reserved.failure.code === "busy_capacity" &&
        reserved.failure.scope === "project"
      ) {
        return "project_capacity_busy";
      }
      if (reserved.failure.code === "busy_caller_quota") {
        if (callerId !== undefined && callerId !== null) {
          blockedCallers.add(callerId.toLowerCase());
          next.entry.callerId = next.entry.callerId ?? callerId;
        }
        return "caller_quota_busy";
      }
      return "capacity_busy";
    }

    let rollback: () => Promise<void> = async () => {};
    try {
      if (this.options.onBeforeQueuedMaterialize !== undefined) {
        await this.options.onBeforeQueuedMaterialize(runId);
      }
      const { materialized, rollback: linkRollback } =
        await materializeWorkspaceBinding({
          runId,
          task,
          binding,
          checkoutRoot: pathCheckoutRoot,
          pinned,
        });
      rollback = linkRollback;

      let metaAfterMaterialize;
      try {
        metaAfterMaterialize = await this.options.store.readRunMeta(owner, runId);
      } catch {
        await rollback().catch(() => undefined);
        this.clearReservation(reserved.provisionalId);
        this.pendingQueuedStarts.delete(runId);
        return "cancelled";
      }
      if (metaAfterMaterialize.status !== "queued") {
        await rollback().catch(() => undefined);
        this.clearReservation(reserved.provisionalId);
        this.pendingQueuedStarts.delete(runId);
        this.workGate.dropHalt(runId);
        return "cancelled";
      }

      const schedulingHalt = this.workGate.ensureHalt(runId);
      const started = await startPipeline({
        submission,
        ...this.browserOption(),
        ...this.hostStageFields(owner),
        agent: this.options.agent,
        store: this.options.store,
        taskYaml,
        taskPath,
        pipeline,
        cwd,
        projectRoot,
        checkoutOverride,
        runId: materialized.runId,
        reuseExistingRun: true,
        checkoutRoot: materialized.checkoutRoot,
        repository: materialized.repository,
        ref: materialized.ref,
        resolvedSha: materialized.resolvedSha,
        runBranch: materialized.runBranch,
        gitSha: ciIdentity?.gitSha,
        ciPrUrl: ciIdentity?.ciPrUrl,
        ciJobUrl: ciIdentity?.ciJobUrl,
        hitl: this.hitl,
        maxActiveStagesPerRun: this.maxActiveStagesPerRun,
        executionMode: this.executionMode,
        stageProcessLauncher: this.stageProcessLauncher,
        operatorCatalog: this.options.operatorCatalog,
        skipGates,
        schedulingHalt,
        functionRouteInvoker: this.options.functionRouteInvoker,
        nextEngine: this.nextEngine,
        ...(this.options.engine !== undefined ? { engine: this.options.engine } : {}),
        ...(skills !== undefined ? { skills } : {}),
        owner: ownerScope(metaAfterMaterialize.ownerScope),
      });
      this.pendingQueuedStarts.delete(runId);
      this.track(reserved.provisionalId, started.runId, started.done);
      this.queuedDone.attach(started.runId, started.done);
      return "started";
    } catch (err) {
      await rollback().catch(() => undefined);
      this.clearReservation(reserved.provisionalId);
      this.pendingQueuedStarts.delete(runId);
      this.workGate.dropHalt(runId);
      if (err instanceof QueuedRunActivationAborted) {
        return "cancelled";
      }
      const reason =
        err instanceof StartLinkError
          ? err.code
          : err instanceof Error
            ? err.message
            : String(err);
      await this.cancelRun(runId, reason);
      return "cancelled";
    }
  }

  private clearReservation(provisionalId: string): void {
    this.removeActiveEntry(provisionalId, true);
  }

  private track(
    provisionalId: string,
    runId: string,
    done: Promise<unknown>,
  ): void {
    const entry = this.active.get(provisionalId) ?? {
      generation: ++this.trackingGeneration,
    };
    this.active.delete(provisionalId);
    this.provisionalIds.delete(provisionalId);
    const generation = ++this.trackingGeneration;
    this.active.set(runId, { ...entry, generation, done });
    if (entry.checkoutKey !== undefined) {
      this.checkoutLeases.set(entry.checkoutKey, runId);
    }
    void done.finally(() => {
      this.untrackIfGeneration(runId, generation);
    });
  }

  private async tryResumeStalledSchedule(owner: OwnerScope, runId: string): Promise<boolean> {
    const detail = await this.options.store.readRun(owner, runId);
    const meta = await this.options.store.readRunMeta(owner, runId);
    if (
      detail.stages.some(
        (stage) =>
          stage.status === "running" || stage.status === "waiting_for_input",
      )
    ) {
      return false;
    }
    if (deriveStatusFromStages(detail.stages, meta.pipeline_dag) !== "running") {
      return false;
    }
    const dag = meta.pipeline_dag;
    if (dag === undefined) return false;

    const hydrated = await hydrateScheduleFromStore(
      this.options.store,
      owner,
      runId,
      dag,
      this.executionMode,
    );
    if (!hydratedScheduleHasRunnableWork(hydrated)) return false;

    const tracked = await this.ensureResumeTracked(owner, runId);
    if (!tracked.ok) {
      log
        .child({ run_id: runId })
        .error(
          "resume.track_failed",
          `resumeStalledSchedules: ${tracked.reason}`,
        );
      return false;
    }

    try {
      const runProjectRoot = meta.project_root ?? this.projectRoot;
      const { meta: loadedMeta, task, loaded, workspaceDir } =
        await loadRunContext(this.options.store, owner, runId, this.cwd);
      noteEngineShadowResume(workspaceDir, runId, loadedMeta.pipeline_id);
      const promise = runPipelineDag({
        prepared: {
          task,
          loaded,
          run: { runId, workspaceDir, owner },
          agent: this.options.agent,
          store: this.options.store,
          cwd: runProjectRoot,
          projectRoot: runProjectRoot,
          checkoutRoot: loadedMeta.checkout_root,
          hitl: this.hitl,
          operatorCatalog: this.options.operatorCatalog,
          ...this.browserOption(),
          ...this.hostStageFields(owner),
        },
        maxActiveStagesPerRun: this.maxActiveStagesPerRun,
        executionMode: this.executionMode,
        stageProcessLauncher: this.stageProcessLauncher,
        initialSchedule: hydrated,
        schedulingHalt: this.workGate.ensureHalt(runId),
      }).then((result) => {
        if (result.outcome !== "waiting") finishEngineShadow(runId, result.reason);
        return result;
      }).finally(() => {
        void syncRunStatusFromStages(this.options.store, owner, runId).catch(() => {});
      });
      this.registerResumeUntrack(runId, promise);
      return true;
    } catch (err) {
      this.removeActiveEntry(runId, false);
      if (err instanceof RunRevisionMissingError) {
        await this.failRunForMissingRevision(owner, runId, detail.stages, err.message);
      }
      throw err;
    }
  }

  private async failRunForMissingRevision(
    owner: OwnerScope,
    runId: string,
    stages: readonly { stage_id: string; status: string }[],
    reason: string,
  ): Promise<void> {
    const target =
      stages.find((s) => s.status !== "succeeded" && s.status !== "skipped") ??
      stages[stages.length - 1];
    if (target === undefined) return;
    try {
      const latest = await this.options.store.getLatestStageExecution(
        owner,
        runId,
        target.stage_id,
      );
      await this.options.store.appendStageEvent(
        owner,
        runId,
        target.stage_id,
        { event: "failed", reason },
        attemptContext(latest?.attempt ?? 1).eventOptions(),
      );
      await this.options.store.updateRunStatus(owner, runId, "failed");
    } catch {
      // the original error is rethrown by the caller
    }
  }

  /**
   * Acquire active tracking + checkout lease for a restart resume before
   * reconstruct starts. Over-max is allowed. Lease held by another run → fail closed.
   */
  private async ensureResumeTracked(
    owner: OwnerScope,
    runId: string,
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    if (this.active.has(runId)) {
      return { ok: true };
    }

    let checkoutKey: string | undefined;
    let durableCheckoutRoot: string | undefined;
    let resumeCallerId: string | null = null;
    let resumeProjectRoot: string | undefined;
    try {
      const meta = await this.options.store.readRunMeta(owner, runId);
      resumeCallerId = meta.caller_id ?? null;
      resumeProjectRoot = meta.project_root
        ? normalizeCatalogPath(meta.project_root)
        : undefined;
      const kind = derivedBindingKindFromMeta(meta);
      if (kind === "checkout") {
        const checkoutRoot = meta.checkout_root;
        if (checkoutRoot !== undefined && checkoutRoot !== "") {
          durableCheckoutRoot = checkoutRoot;
          checkoutKey = await toCheckoutLeaseKey(checkoutRoot);
        }
      }
    } catch (err) {
      log
        .child({ run_id: runId })
        .error(
          "resume.checkout_root_failed",
          `invariant: trackResume failed reading checkout_root for run ${runId}; continuing without checkout lease: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
    }

    const conflictHolder = this.findActiveCheckoutConflict(
      runId,
      checkoutKey,
      durableCheckoutRoot,
    );
    if (conflictHolder !== undefined) {
      return {
        ok: false,
        reason: `duplicate_checkout_resume: checkout already held by ${conflictHolder}`,
      };
    }

    if (checkoutKey !== undefined) {
      this.checkoutLeases.set(checkoutKey, runId);
    }
    this.active.set(runId, {
      checkoutKey,
      durableCheckoutRoot,
      projectRoot: resumeProjectRoot,
      callerId: resumeCallerId,
      generation: ++this.trackingGeneration,
    });
    return { ok: true };
  }

  private registerResumeUntrack(
    runId: string,
    done: Promise<unknown>,
  ): void {
    const entry = this.active.get(runId);
    if (entry === undefined) return;
    const generation = ++this.trackingGeneration;
    // A scheduler may still drive sibling stages: stay tracked until it and the resumed stage have both settled.
    const previous = (entry as { done?: Promise<unknown> }).done;
    const both = previous !== undefined ? Promise.allSettled([previous, done]) : done;
    this.active.set(runId, { ...entry, generation, done: both as typeof done });
    done = both;
    void done.finally(() => {
      this.untrackIfGeneration(runId, generation);
    });
  }

  private findActiveCheckoutConflict(
    runId: string,
    checkoutKey: string | undefined,
    durableCheckoutRoot: string | undefined,
  ): string | undefined {
    if (checkoutKey !== undefined) {
      const holder = this.checkoutLeases.get(checkoutKey);
      if (holder !== undefined && holder !== runId) {
        return holder;
      }
    }
    for (const [otherId, entry] of this.active) {
      if (otherId === runId) continue;
      if (
        checkoutKey !== undefined &&
        entry.checkoutKey !== undefined &&
        entry.checkoutKey === checkoutKey
      ) {
        return otherId;
      }
      if (
        durableCheckoutRoot !== undefined &&
        durableCheckoutRoot !== "" &&
        entry.durableCheckoutRoot !== undefined &&
        entry.durableCheckoutRoot === durableCheckoutRoot
      ) {
        return otherId;
      }
    }
    return undefined;
  }

  private async quarantineAttachRun(
    owner: OwnerScope,
    runId: string,
    waitingStages: Array<{ stage_id: string }>,
    reason: string,
  ): Promise<void> {
    for (const stage of waitingStages) {
      try {
        await this.options.store.appendStageEvent(owner, runId, stage.stage_id, {
          event: "failed",
          reason,
        });
      } catch {
        // ignore secondary failures — still fail-closed in memory
      }
    }
    try {
      await runEffect(
        Effect.gen(function* () {
          const runStore = yield* RunStoreService;
          yield* runStore.updateRunStatus(owner, runId, "failed");
        }).pipe(Effect.provide(runStoreFromInstance(this.options.store))),
      );
    } catch {
      // ignore secondary failures — still fail-closed in memory
    }
    log.child({ run_id: runId }).error("attach.quarantined", reason);
  }

  private untrackIfGeneration(runId: string, generation: number): void {
    const entry = this.active.get(runId);
    if (entry === undefined || entry.generation !== generation) return;
    this.removeActiveEntry(runId, false);
  }

  private removeActiveEntry(id: string, isProvisional: boolean): void {
    const entry = this.active.get(id);
    if (!entry) return;
    this.active.delete(id);
    this.workGate.dropHalt(id);
    if (isProvisional) {
      this.provisionalIds.delete(id);
    }
    if (
      entry.checkoutKey !== undefined &&
      this.checkoutLeases.get(entry.checkoutKey) === id
    ) {
      this.checkoutLeases.delete(entry.checkoutKey);
    }
    if (!isProvisional) {
      void this.drainAdmissionQueue();
    }
  }
}
