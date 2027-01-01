import type { ProviderErrorDetail } from "../types/providerError.js";
import { runWithOwner } from "../owner/context.js";
import type { MemoryStorePort } from "../memory/store.js";
import type { StageHandle, StagePort } from "../agent/port.js";
import type { ArtifactHostServices } from "../artifacts/bindingQuery.js";
import type { StageBrowserSupport } from "../browser/browserHost.js";
import { isHumanLoginStage } from "../browser/humanLogin.js";
import { runOwnerScope } from "../browser/ownerScope.js";
import { ownerScope } from "../owner/ownerScope.js";
import { createRunLiveness } from "../browser/runLiveness.js";
import { resolveStageBrowserEnv } from "../browser/stageBrowserEnv.js";
import {
  acquireStageProfile,
  profileWaitingMessage,
} from "../browser/stageProfileLock.js";
import type { ChannelHost } from "../channels/host.js";
import type { StageScheduleState } from "../config/joinReadiness.js";
import { WAIT_WITHOUT_WORKER_DISPATCH } from "../hitl/waitSupport.js";
import type { StageHitlController } from "../hitl/controller.js";
import type { RunPipelineDagSnapshot, RunStore } from "../runstore/port.js";
import { definitionIdForInstance } from "../runstore/stageInstanceId.js";
import { stageBindingEnvFromRun } from "./stageRoots.js";
import type { StageEnvelope } from "../types/envelope.js";
import type { LoadedPipeline } from "../types/pipeline.js";
import type { LoadedStageConfig } from "../types/stage.js";
import type { TaskFile } from "../types/task.js";
import type { FunctionRouteInvoker } from "./functionRoute.js";
import {
  activeReplayId,
  launchFor,
  onRouteStageRunning,
  type ReplayScheduleHandle,
} from "./replayLifecycle.js";
import {
  prepareResumeAttemptHome,
  secretUnavailableMessage,
} from "./resumeAttemptPrep.js";
import { attemptContext, resumeSessionFilePath } from "./stageAttemptContext.js";
import type { OperatorCatalog } from "./stageAttemptBootstrap.js";
import type { StageExecutionMode } from "./stageConcurrency.js";
import type { StageProcessLauncher } from "./stageProcessLauncher.js";
import { isRunStageWaiting, runStage } from "./stageRunner.js";
import { buildInprocessStageEnv, stageCapabilityFailure, workerFallbackReason } from "./inprocessStage.js";
import { logger } from "../logging/logger.js";
import { stopActor, type SchedulingHalt } from "./workGate.js";
import { markStageInterrupted } from "./stageRecovery.js";
import type { OwnerScope } from "../owner/ownerScope.js";

type SchedulerHalt = Partial<SchedulingHalt> & { halted: boolean };

export type StageAttemptActiveCount = { n: number };

export type StageAttemptLaunchInput = {
  stageId: string;
  dag: RunPipelineDagSnapshot;
  stageById: Map<string, LoadedStageConfig>;
  states: Map<string, StageScheduleState>;
  activeCount: StageAttemptActiveCount;
  resolveLaunchAttempt: (stageId: string) => Promise<number>;
  browserOf: () => StageBrowserSupport;
  store: RunStore;
  run: { runId: string; workspaceDir: string; owner: OwnerScope };
  executionMode: StageExecutionMode;
  factoryCwd: string;
  loaded: LoadedPipeline;
  stageBinding: ReturnType<typeof stageBindingEnvFromRun>;
  prepared: {
    operatorCatalog?: OperatorCatalog;
    skipGates?: boolean;
    browser?: StageBrowserSupport;
    artifacts?: ArtifactHostServices;
    /** Host memories. Default: the folders under `$STAGEFLOW_HOME`. */
    memories?: MemoryStorePort;
    channelHost?: ChannelHost;
  };
  agent: StagePort;
  task: TaskFile;
  checkoutRoot?: string;
  hitl?: StageHitlController;
  completedEnvelopes?: Map<string, StageEnvelope>;
  feedbackSchedule: ReplayScheduleHandle;
  schedulingHalt?: SchedulerHalt;
  stageProcessLauncher?: StageProcessLauncher;
  functionRouteInvoker?: FunctionRouteInvoker;
  /** In-process runs return when the stage opens a gate, instead of blocking on the operator. */
  workerMode?: boolean;
  onHandle?: (handle: StageHandle) => void;
  onStageFailure: (
    stageId: string,
    reason: string,
    envelope?: StageEnvelope,
    providerError?: ProviderErrorDetail,
  ) => Promise<void>;
  onStageSuccess: (stageId: string, envelope: StageEnvelope) => Promise<void>;
  handlePostSuccessError: (stageId: string, reason: string) => Promise<void>;
  noteLoginCompleted: (stage: LoadedStageConfig, stageId: string) => Promise<void>;
  noteBlockedBrowserStage: (
    stage: { browser?: { profile?: string } },
    envelope: StageEnvelope | undefined,
  ) => Promise<boolean>;
  retryBlockedStage: (stageId: string, switched: boolean) => Promise<boolean>;
  notifyRetryRootTerminal: (stageId: string, outcome: "succeeded" | "failed" | "skipped") => void;
};

/**
 * Prepares and launches one stage attempt: profile lease, credentials, browser
 * env, then the process launcher or in-process `runStage`. The caller applies
 * the same success and failure bookkeeping it did before this was extracted.
 */
export async function launchStageAttempt(input: StageAttemptLaunchInput): Promise<void> {
  // A stage attempt is its run's work, whether a request, a trigger or a Host restart started it.
  return runWithOwner(input.run.owner, () => launchStageAttemptAsOwner(input));
}

async function launchStageAttemptAsOwner(input: StageAttemptLaunchInput): Promise<void> {
  const {
    stageId,
    dag,
    stageById,
    states,
    activeCount,
    store,
    run,
    optionsHalt,
  } = {
    ...input,
    optionsHalt: input.schedulingHalt,
  };
  const { owner } = run;
  const stage = stageById.get(definitionIdForInstance(dag, stageId));
  if (!stage) {
    await input.onStageFailure(stageId, `stage config missing for "${stageId}"`);
    return;
  }
  const definitionId = definitionIdForInstance(dag, stageId);

  const attempt = await input.resolveLaunchAttempt(stageId);
  if (stage.browser?.profile !== undefined) {
    const profile = stage.browser.profile;
    // A stage queued behind another run's lease must not hold one of this
    // run's active slots; it takes the slot back once it joins the lease.
    let slotReleased = false;
    let acquired: Awaited<ReturnType<typeof acquireStageProfile>>;
    try {
      acquired = await acquireStageProfile(input.browserOf(), {
        scope: await runOwnerScope(input.browserOf(), { runId: run.runId }),
        profile,
        owner: { runId: run.runId, stageId },
        isRunLive: createRunLiveness(store),
        halted: () => optionsHalt?.halted === true,
        onWaiting: async (holder) => {
          if (!slotReleased) {
            slotReleased = true;
            activeCount.n -= 1;
          }
          await store.appendStageEvent(
            owner,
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
      });
    } finally {
      if (slotReleased) activeCount.n += 1;
    }
    if (acquired === "halted") {
      states.set(stageId, "skipped");
      return;
    }
  }
  const attemptCtx = attemptContext(attempt);
  const prep = launchFor(input.feedbackSchedule, stageId);
  const feedbackLoopContext = prep?.feedbackLoopContext;
  const sessionMode = prep?.sessionMode;
  const priorAttempt = prep?.priorAttempt;
  const resumeToken =
    sessionMode === "feedback_resume" && priorAttempt !== undefined
      ? resumeSessionFilePath(run.workspaceDir, stageId, priorAttempt)
      : undefined;

  if (activeReplayId(input.feedbackSchedule) !== undefined && feedbackLoopContext !== undefined) {
    await onRouteStageRunning({
      owner,
      store,
      runId: run.runId,
      schedule: input.feedbackSchedule,
      stageId,
    });
  }

  const capabilityFailure = await stageCapabilityFailure({
    stageId,
    stage,
    pipelineAgent: input.loaded.pipeline.agent,
    projectRoot: input.factoryCwd,
  });
  if (capabilityFailure !== undefined) {
    await input.onStageFailure(stageId, capabilityFailure);
    return;
  }

  let grants;
  let attemptHome: string;
  let cleanupAttemptCredentials: () => void;
  try {
    const home = await prepareResumeAttemptHome({
      workspaceDir: run.workspaceDir,
      stageId,
      attempt,
      secrets: stage.secrets,
      hostEnv: process.env,
      owner,
      logContext: { run_id: run.runId, stage_id: stageId },
    });
    grants = home.grants;
    attemptHome = home.attemptHome;
    cleanupAttemptCredentials = home.cleanup;
  } catch (err) {
    await input.onStageFailure(stageId, secretUnavailableMessage(err));
    return;
  }

  let browserEnv: Record<string, string> | undefined;
  try {
    browserEnv = await resolveStageBrowserEnv(input.browserOf(), {
      runId: run.runId,
      stageId,
      scope: await runOwnerScope(input.browserOf(), { runId: run.runId }),
      runDir: run.workspaceDir,
      browser: stage.browser,
      attempt,
      humanLogin: isHumanLoginStage(dag, definitionId, stage.browser),
    });
  } catch (err) {
    cleanupAttemptCredentials();
    await input.onStageFailure(stageId, err instanceof Error ? err.message : String(err));
    return;
  }

  const workerReason =
    input.stageProcessLauncher === undefined
      ? undefined
      : await workerFallbackReason(input.executionMode, {
          stage,
          pipelineAgent: input.loaded.pipeline.agent,
          projectRoot: input.factoryCwd,
        });
  if (workerReason !== undefined) {
    logger.info(
      "stage.inprocess.worker",
      `stage runs in a stage worker in inprocess mode: ${workerReason}`,
      { run_id: run.runId, stage_id: stageId, attempt },
    );
  }
  if (input.executionMode === "process" || workerReason !== undefined) {
    const launcher = input.stageProcessLauncher;
    if (!launcher) {
      cleanupAttemptCredentials();
      await input.onStageFailure(stageId, "stage process launcher is not configured");
      return;
    }
    let launchResult;
    try {
      launchResult = await launcher.launch({
        runId: run.runId,
        owner,
        stageId,
        rootDir: input.factoryCwd,
        stage,
        factoryCwd: input.factoryCwd,
        workspaceDir: run.workspaceDir,
        pipelineId: input.loaded.pipeline.id,
        attempt,
        env: input.stageBinding.env,
        bindingKind: input.stageBinding.kind,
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
        ...(input.prepared.operatorCatalog !== undefined
          ? { operatorCatalog: input.prepared.operatorCatalog }
          : {}),
        ...(input.prepared.skipGates ? { skipGates: true } : {}),
      });
    } finally {
      cleanupAttemptCredentials();
    }
    if (launchResult.type === "succeeded") {
      try {
        const envelope = await store.readEnvelope(owner, run.runId, stageId);
        await input.onStageSuccess(stageId, envelope);
        await input.noteLoginCompleted(stage, stageId);
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        await input.handlePostSuccessError(stageId, reason);
      }
      return;
    }
    if (launchResult.type === "waiting") {
      states.set(stageId, "waiting");
      return;
    }
    if (optionsHalt?.hostShutdown) {
      states.set(stageId, "waiting");
      return;
    }
    // An operator abandon kills the worker; record why, not the signal it died from.
    const abandonedReason = optionsHalt?.abandoned?.get(stageId)?.reason;
    const failureReason = abandonedReason ?? launchResult.reason;
    const recorded = await store.listStageEvents(owner, run.runId, stageId, attempt);
    if (!recorded.some((event) => event.event === "failed")) {
      const actor = stopActor(optionsHalt, stageId);
      if (actor !== undefined) {
        await markStageInterrupted({
          owner,
          store,
          runId: run.runId,
          stageId,
          reason: failureReason,
          status: "failed",
          attemptCtx: attemptContext(attempt),
          actor,
        });
      } else {
        await store.appendStageEvent(
          owner,
          run.runId,
          stageId,
          {
            event: "failed",
            reason: failureReason,
            ...(launchResult.providerError !== undefined ? { provider_error: launchResult.providerError } : {}),
          },
          { attempt },
        );
      }
    }
    if (abandonedReason === undefined) {
      const blocked = await input.noteBlockedBrowserStage(
        stage,
        await store.readEnvelope(owner, run.runId, stageId).catch(() => undefined),
      );
      if (await input.retryBlockedStage(stageId, blocked)) return;
    }
    await input.onStageFailure(stageId, failureReason, undefined, launchResult.providerError);
    return;
  }

  const loopEnv =
    input.executionMode === "inprocess"
      ? buildInprocessStageEnv({
          hostEnv: process.env,
          owner,
          grants,
          attemptHome,
          ...(browserEnv !== undefined ? { browserEnv } : {}),
          binding: input.stageBinding,
        })
      : undefined;
  for (const warning of loopEnv?.warnings ?? []) {
    logger.warn("stage.env.passthrough", warning, {
      run_id: run.runId,
      stage_id: stageId,
    });
  }
  const stageAborts = optionsHalt
    ? (optionsHalt.stageAborts ??= new Map())
    : undefined;
  const stageAbort = loopEnv !== undefined ? new AbortController() : undefined;
  if (stageAbort !== undefined) stageAborts?.set(stageId, stageAbort);

  const result = await runStage({
    owner,
    agent: input.agent,
    store,
    runId: run.runId,
    stage,
    stageId,
    task: input.task,
    dag,
    checkoutRoot: input.checkoutRoot,
    workspaceDir: run.workspaceDir,
    hitl: input.hitl,
    attemptCtx,
    factoryCwd: input.factoryCwd,
    operatorCatalog: input.prepared.operatorCatalog,
    ...(input.completedEnvelopes !== undefined ? { completedEnvelopes: input.completedEnvelopes } : {}),
    skipGates: input.prepared.skipGates,
    ...(input.prepared.browser !== undefined ? { browser: input.prepared.browser } : {}),
    stageEnv: loopEnv?.env ?? {
      ...input.stageBinding.env,
      ...grants.env,
      ...browserEnv,
      HOME: attemptHome,
    },
    ...(loopEnv !== undefined ? { execEnv: loopEnv.env } : {}),
    ...(stageAbort !== undefined ? { abortSignal: stageAbort.signal } : {}),
    stopActor: () => stopActor(optionsHalt, stageId),
    ...(sessionMode !== undefined ? { sessionMode } : {}),
    ...(feedbackLoopContext !== undefined ? { feedbackLoopContext } : {}),
    ...(resumeToken !== undefined ? { resumeToken } : {}),
    ...(input.workerMode === true ? { workerMode: true, keepHandleOnWait: true } : {}),
    ...(input.onHandle !== undefined ? { onHandle: input.onHandle } : {}),
    ...(input.functionRouteInvoker !== undefined
      ? { functionRouteInvoker: input.functionRouteInvoker }
      : {}),
    ...(input.prepared.artifacts ? { artifacts: input.prepared.artifacts } : {}),
    ...(input.prepared.memories !== undefined ? { memories: input.prepared.memories } : {}),
    ...(input.prepared.channelHost ? { channelHost: input.prepared.channelHost } : {}),
  }).finally(() => {
    if (stageAbort !== undefined && stageAborts?.get(stageId) === stageAbort) {
      stageAborts.delete(stageId);
    }
  });
  cleanupAttemptCredentials();

  if (isRunStageWaiting(result)) {
    if (input.workerMode === true) {
      states.set(stageId, "waiting");
      return;
    }
    await input.onStageFailure(stageId, WAIT_WITHOUT_WORKER_DISPATCH);
    return;
  }

  if (!result.ok) {
    if (optionsHalt?.hostShutdown) {
      states.set(stageId, "waiting");
      return;
    }
    if (await input.retryBlockedStage(stageId, await input.noteBlockedBrowserStage(stage, result.envelope))) {
      return;
    }
    await input.onStageFailure(
      stageId,
      optionsHalt?.abandoned?.get(stageId)?.reason ?? result.reason ?? "stage failed",
      result.envelope,
      result.providerError,
    );
    return;
  }
  if (result.envelope) {
    try {
      await input.onStageSuccess(stageId, result.envelope);
      await input.noteLoginCompleted(stage, stageId);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      await input.handlePostSuccessError(stageId, reason);
    }
  } else {
    states.set(stageId, "succeeded");
    input.notifyRetryRootTerminal(stageId, "succeeded");
  }
}
