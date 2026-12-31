import { Effect } from "effect";
import type { MemoryStorePort } from "../memory/store.js";
import { readPinnedRevision } from "./runRevision.js";
import type {
  StagePort,
  FeedbackLoopContext,
  StageHandle,
  StageHandleCloseOptions,
  StageRunResult,
  StageSessionMode,
} from "../agent/port.js";
import {
  StagePortService,
  stageHandleLayer,
  stagePortFromInstance,
} from "../agent/stagePortEffect.js";
import { runEffect } from "../effect/runEffect.js";
import type { StageLogLine } from "../agent/activity.js";
import { stampGateRequest, type HostGateContext } from "../browser/gateHandoff.js";
import { stageGateContext } from "../browser/stageHandoff.js";
import type { BrowserRunner, StageBrowserSupport } from "../browser/browserHost.js";
import type { StageEnvelope } from "../types/envelope.js";
import type { LoadedStageConfig } from "../types/stage.js";
import type { TaskFile } from "../types/task.js";
import type { RunStore } from "../runstore/port.js";
import { RunStoreService, runStoreFromInstance } from "../runstore/runStoreEffect.js";
import type { StageLogEvent } from "../runstore/port.js";
import { deriveExecutionPatchFromEvent } from "../runstore/stageExecution.js";
import type { ResolvedPipelineDag } from "../types/pipeline.js";
import type { StageAttemptContext } from "./stageAttemptContext.js";
import {
  buildStageRoots,
  withResolvedAuthPath,
  type StageRoots,
} from "./stageRoots.js";
import {
  createDefaultHitlQaHooks,
  recordWaitEnter,
  type StageHitlController,
} from "../hitl/controller.js";
import {
  NO_HITL_CONTROLLER_REASON,
  SKIP_GATES_WAIT_REASON,
} from "../hitl/waitSupport.js";
import {
  openStageAttempt,
  type OperatorCatalog,
} from "./stageAttemptBootstrap.js";
import type { ArtifactHostServices } from "../artifacts/bindingQuery.js";
import type { ChannelHost } from "../channels/host.js";
import { runWithFunctionChecks, type FunctionCheckScope } from "../envelope/functionVerification.js";
import { commitFunctionRoute, type FunctionRouteInvoker } from "./functionRoute.js";
import { stageFunctionCallPlace } from "../functions/stageCall.js";
import { createFunctionInvoker } from "../functions/invoke.js";
import { ownerScope } from "../owner/ownerScope.js";
import { createVerifiedStageExecution } from "./verifiedStageExecution.js";
import {
  createFunctionCheckScope,
  functionIdsForStage,
  pinMissingRunFunctions,
} from "./stageFunctionChecks.js";
import { BROWSER_STAGE_PATTERNS, redact } from "../logging/redact.js";
import { getNamedSecrets } from "../logging/namedSecrets.js";
import { isStageTimeoutReason } from "../agent/stageTimeout.js";
import type { OperatorActor } from "../types/operatorActor.js";
import type { OwnerScope } from "../owner/ownerScope.js";

export type RunStageOutcome = StageRunResult | { waiting: true };

export type RunStageYieldLoopResult = StageRunResult | { waiting: true };

export function isRunStageWaiting(
  outcome: RunStageOutcome,
): outcome is { waiting: true } {
  return "waiting" in outcome && outcome.waiting === true;
}

export type RunStageOptions = {
  agent: StagePort;
  store: RunStore;
  /** The run's owner: every store call for the run passes it. */
  owner: OwnerScope;
  runId: string;
  stage: LoadedStageConfig;
  task: TaskFile;
  dag?: ResolvedPipelineDag;
  priorEnvelope?: StageEnvelope | null;
  checkoutRoot?: string;
  workspaceDir?: string;
  hitl?: StageHitlController;
  /** Skip appending `started` (restart reconstruct already past start). */
  skipStarted?: boolean;
  /** When set, used instead of buildStageRoots (worker cursor isolation). */
  roots?: StageRoots;
  /**
   * When set, use this handle instead of openStage (restart: caller opens and
   * may pre-inject the answer before the yield loop).
   */
  existingHandle?: StageHandle;
  workerMode?: boolean;
  attemptCtx?: StageAttemptContext;
  /** Factory project root for credential binding (settings + SF-owned auth). */
  factoryCwd?: string;
  operatorCatalog?: OperatorCatalog;
  completedEnvelopes?: Map<string, StageEnvelope>;
  skipGates?: boolean;
  stageId?: string;
  sessionMode?: StageSessionMode;
  feedbackLoopContext?: FeedbackLoopContext;
  resumeToken?: string;
  stageEnv?: Record<string, string>;
  /** `inprocess` mode: the curated environment every host tool command runs with. */
  execEnv?: Record<string, string>;
  /** `inprocess` mode: aborting closes the stage session and kills the tool processes it started. */
  abortSignal?: AbortSignal;
  /** Who is stopping the stage, recorded on the failure the abort causes. */
  stopActor?: () => OperatorActor | undefined;
  /** Test seam for the Host login check run by a `browser_login` verify item. */
  browser?: Pick<StageBrowserSupport, "runner" | "loginCheck">;
  functionRouteInvoker?: FunctionRouteInvoker;
  artifacts?: ArtifactHostServices;
  /** Host memories. Default: the folders under `$STAGEFLOW_HOME`. */
  memories?: MemoryStorePort;
  channelHost?: ChannelHost;
  /**
   * Runs after the agent turn and before completion verification records a
   * verdict. Used to copy a sandbox desk back onto the host tree.
   */
  beforeVerify?: () => Promise<void>;
  /**
   * When a stage asks the operator, leave its handle open so a later resume
   * continues the same session.
   */
  keepHandleOnWait?: boolean;
  onHandle?: (handle: StageHandle) => void;
};

const LIFECYCLE_EVENTS = new Set([
  "started",
  "resumed",
  "waiting_for_input",
  "succeeded",
  "failed",
]);

async function ensureStageExecutionForAttempt(
  store: RunStore,
  owner: OwnerScope,
  runId: string,
  stageId: string,
  attempt: number,
): Promise<void> {
  try {
    await runEffect(
      Effect.gen(function* () {
        const runStore = yield* RunStoreService;
        yield* runStore.getStageExecution(owner, runId, stageId, attempt);
      }).pipe(Effect.provide(runStoreFromInstance(store))),
    );
  } catch {
    if (attempt !== 1) {
      throw new Error(
        `Stage execution not found: ${runId}/${stageId} attempt ${attempt}`,
      );
    }
    await runEffect(
      Effect.gen(function* () {
        const runStore = yield* RunStoreService;
        yield* runStore.createStageExecution(owner, runId, stageId);
      }).pipe(Effect.provide(runStoreFromInstance(store))),
    );
  }
}

async function attemptFailedSinceStart(
  store: RunStore,
  owner: OwnerScope,
  runId: string,
  stageId: string,
  attemptNum: number,
): Promise<boolean> {
  let existing: StageLogEvent[];
  try {
    existing = await store.listStageEvents(owner, runId, stageId, attemptNum);
  } catch {
    return false;
  }
  let lastStart = -1;
  for (let i = 0; i < existing.length; i += 1) {
    const name = existing[i]?.event;
    if (name === "started" || name === "resumed") lastStart = i;
  }
  return existing.slice(lastStart + 1).some((entry) => entry.event === "failed");
}

async function appendLifecycleEventAndPatchExecution(options: {
  store: RunStore;
  owner: OwnerScope;
  runId: string;
  stageId: string;
  event: StageLogEvent;
  attemptCtx?: StageAttemptContext;
}): Promise<void> {
  const { owner } = options;
  const { store, runId, stageId, event, attemptCtx } = options;
  const attemptNum = attemptCtx?.attempt ?? 1;
  const attemptOpt = attemptCtx?.eventOptions();
  if (event.event === "failed" || event.event === "succeeded") {
    // Residual window: this read is not in the same store transaction as the append.
    if (await attemptFailedSinceStart(store, owner, runId, stageId, attemptNum)) {
      if ("usage" in event && event.usage !== undefined) {
        try {
          await store.updateStageExecution(owner, runId, stageId, attemptNum, {
            usage: event.usage,
            cost_usd: event.usage.costUsd,
          });
        } catch {
          // no execution row yet
        }
      }
      return;
    }
  }
  await runEffect(
    Effect.gen(function* () {
      const runStore = yield* RunStoreService;
      yield* runStore.appendStageEvent(owner, runId, stageId, event, attemptOpt);
    }).pipe(Effect.provide(runStoreFromInstance(store))),
  );
  if (!LIFECYCLE_EVENTS.has(event.event)) return;
  try {
    const execution = await runEffect(
      Effect.gen(function* () {
        const runStore = yield* RunStoreService;
        return yield* runStore.getStageExecution(owner, runId, stageId, attemptNum);
      }).pipe(Effect.provide(runStoreFromInstance(store))),
    );
    const patch = deriveExecutionPatchFromEvent(event, execution);
    if (Object.keys(patch).length === 0) return;
    await runEffect(
      Effect.gen(function* () {
        const runStore = yield* RunStoreService;
        yield* runStore.updateStageExecution(owner, runId, stageId, attemptNum, patch);
      }).pipe(Effect.provide(runStoreFromInstance(store))),
    );
  } catch {
    // no execution row yet
  }
}

async function runBeforeVerify(
  beforeVerify: (() => Promise<void>) | undefined,
): Promise<string | undefined> {
  if (beforeVerify === undefined) return undefined;
  try {
    await beforeVerify();
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

async function finalizeStageResult(options: {
  store: RunStore;
  owner: OwnerScope;
  runId: string;
  stageId: string;
  result: StageRunResult;
  activityChain: Promise<void>;
  attemptCtx?: StageAttemptContext;
  browser?: boolean;
  stopActor?: OperatorActor;
}): Promise<StageRunResult> {
  const { owner } = options;
  const { store, runId, stageId, result, activityChain, attemptCtx, browser } =
    options;
  const attemptOpt = attemptCtx?.eventOptions();
  const attemptNum = attemptCtx?.attempt ?? 1;
  await activityChain;

  const alreadyFailed = await attemptFailedSinceStart(store, owner, runId, stageId, attemptNum);
  if (result.envelope && !alreadyFailed) {
    await store.writeEnvelope(
      owner,
      runId,
      stageId,
      browser
        ? (redact(result.envelope as unknown as Record<string, unknown>, {
            patterns: BROWSER_STAGE_PATTERNS,
            namedSecrets: getNamedSecrets(),
          }) as unknown as StageEnvelope)
        : result.envelope,
      attemptOpt,
    );
  }

  if (!result.ok) {
    await appendLifecycleEventAndPatchExecution({
      owner,
      store,
      runId,
      stageId,
      event: {
        event: "failed",
        reason: result.reason,
        usage: result.usage,
        ...(result.providerError !== undefined ? { provider_error: result.providerError } : {}),
        ...(options.stopActor ? { actor: options.stopActor } : {}),
      },
      attemptCtx,
    });
    console.error(`Stage ${stageId} failed: ${result.reason}`);
    return result;
  }

  await appendLifecycleEventAndPatchExecution({
    owner,
    store,
    runId,
    stageId,
    event: { event: "succeeded", usage: result.usage },
    attemptCtx,
  });
  console.error(`Stage ${stageId} succeeded.`);
  return result;
}

/**
 * Yield loop: next() until completed; on wait, coordinator enterWait (KTD6).
 */
export async function runStageYieldLoop(options: {
  handle: StageHandle;
  owner: OwnerScope;
  runId: string;
  stageId: string;
  hitl?: StageHitlController;
  workerMode?: boolean;
  store?: RunStore;
  attemptCtx?: StageAttemptContext;
  skipGates?: boolean;
  gateContext?: HostGateContext;
}): Promise<RunStageYieldLoopResult> {
  const { handle, owner, runId, stageId, hitl, workerMode, store, attemptCtx, skipGates, gateContext } = options;
  const stagePortLayer = stageHandleLayer(handle);

  while (true) {
    const event = await runEffect(
      Effect.gen(function* () {
        const stagePort = yield* StagePortService;
        return yield* stagePort.next(handle);
      }).pipe(Effect.provide(stagePortLayer)),
    );
    if (event.status === "waiting_for_input") {
      const request = stampGateRequest(event.request, gateContext);
      if (skipGates) {
        return {
          ok: false,
          reason: SKIP_GATES_WAIT_REASON,
        };
      }
      if (workerMode) {
        if (!store) {
          return {
            ok: false,
            reason: "workerMode requires store",
          };
        }
        await recordWaitEnter({
          owner,
          store,
          runId,
          stageId,
          request,
          attemptCtx,
          qaHooks: createDefaultHitlQaHooks(store),
        });
        return { waiting: true };
      }
      if (!hitl) {
        return {
          ok: false,
          reason: NO_HITL_CONTROLLER_REASON,
        };
      }
      await hitl.enterWait(owner, runId, stageId, handle, request, attemptCtx);
      continue;
    }
    return event.result;
  }
}

export async function runStage(
  options: RunStageOptions,
): Promise<RunStageOutcome> {
  const {
    agent,
    store,
    owner,
    runId,
    stage,
    task,
    dag,
    checkoutRoot,
    workspaceDir,
    hitl,
    skipStarted,
    existingHandle,
    workerMode,
    roots: rootsOverride,
    attemptCtx,
    factoryCwd,
    operatorCatalog,
    completedEnvelopes,
    skipGates,
    sessionMode,
    feedbackLoopContext,
    resumeToken,
    stageEnv,
    execEnv,
    abortSignal,
    browser: browserSeams,
    beforeVerify,
  } = options;
  const stageId = options.stageId ?? stage.id;
  const attemptOpt = attemptCtx?.eventOptions();
  const baseRoots =
    rootsOverride ??
    buildStageRoots(
      workspaceDir ?? store.getWorkspaceDir(runId),
      stageId,
      checkoutRoot,
      attemptCtx,
    );
  const roots =
    factoryCwd !== undefined
      ? withResolvedAuthPath(baseRoots, factoryCwd)
      : baseRoots;
  const attempt = attemptCtx?.attempt ?? 1;
  await ensureStageExecutionForAttempt(store, owner, runId, stageId, attempt);
  await store.ensureAttemptWorkspace(owner, runId, stageId, attempt);
  if (!skipStarted) {
    await appendLifecycleEventAndPatchExecution({
      owner,
      store,
      runId,
      stageId,
      event: { event: "started" },
      attemptCtx,
    });
  }
  let functionScope: FunctionCheckScope | undefined;
  const functionIds = functionIdsForStage(stage, dag, stageId);
  if (functionIds.length > 0) {
    if (factoryCwd === undefined) {
      const reason = "function checks require a project store";
      await appendLifecycleEventAndPatchExecution({
        owner,
        store,
        runId,
        stageId,
        event: { event: "failed", reason },
        attemptCtx,
      });
      return { ok: false, reason };
    }
    try {
      const { pinnedRevision, runOwner } = await runEffect(
        Effect.gen(function* () {
          const runStore = yield* RunStoreService;
          const meta = yield* runStore.readRunMeta(owner, runId);
          const revision = yield* Effect.tryPromise({
            try: () => readPinnedRevision(store, meta),
            catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
          });
          return { pinnedRevision: revision, runOwner: ownerScope(meta.ownerScope) };
        }).pipe(Effect.provide(runStoreFromInstance(store))),
      );
      const invoker = createFunctionInvoker({ store: store.functions }).forOwner(runOwner);
      await pinMissingRunFunctions(
        invoker.service,
        factoryCwd,
        runId,
        functionIds,
        pinnedRevision?.sources,
      );
      functionScope = createFunctionCheckScope({
        invoker,
        projectRoot: factoryCwd,
        runId,
        stageId,
        attempt,
        roots,
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      await appendLifecycleEventAndPatchExecution({
        owner,
        store,
        runId,
        stageId,
        event: { event: "failed", reason },
        attemptCtx,
      });
      return { ok: false, reason };
    }
  }
  const verifiedExecution = createVerifiedStageExecution({
    owner,
    store,
    runId,
    stageId,
    attempt,
    stage,
    dag,
    roots,
    commandEnv: stageEnv ?? process.env,
    replayLaunch: feedbackLoopContext !== undefined,
    ...(stage.browser?.check !== undefined
      ? {
          browserLogin: {
            check: stage.browser.check,
            ...(browserSeams?.runner !== undefined
              ? { runner: browserSeams.runner }
              : {}),
            ...(browserSeams?.loginCheck !== undefined
              ? { options: browserSeams.loginCheck }
              : {}),
          },
        }
      : {}),
    ...(functionScope !== undefined ? { functions: functionScope } : {}),
  });
  await verifiedExecution.prepare();
  console.error(`Running stage ${stageId} (${stage.model})...`);

  let activityChain = Promise.resolve();
  const enqueueActivity = (event: StageLogLine) => {
    activityChain = activityChain.then(() =>
      store.appendStageEvent(owner, runId, stageId, event, attemptOpt),
    );
  };

  let handle: StageHandle;
  if (existingHandle) {
    handle = existingHandle;
  } else {
    const opened = await openStageAttempt({
      owner,
      agent,
      store,
      runId,
      stage,
      stageId,
      task,
      dag: dag ?? {
        nodes: [
          { id: stageId, needs: null, needsEdges: [], ancestors: [], stageIndex: 0 },
        ],
        roots: [stageId],
        childrenOf: {},
      },
      checkoutRoot,
      workspaceDir: workspaceDir ?? store.getWorkspaceDir(runId),
      factoryCwd,
      attemptCtx,
      operatorCatalog,
      roots,
      completedEnvelopes,
      ...(sessionMode !== undefined ? { sessionMode } : {}),
      ...(feedbackLoopContext !== undefined ? { feedbackLoopContext } : {}),
      ...(resumeToken !== undefined ? { resumeToken } : {}),
      ...(stageEnv !== undefined ? { stageEnv } : {}),
      ...(execEnv !== undefined ? { execEnv } : {}),
      ...(options.artifacts ? { artifacts: options.artifacts } : {}),
      ...(options.memories !== undefined ? { memories: options.memories } : {}),
      ...(options.channelHost ? { channelHost: options.channelHost } : {}),
      onActivity: (event) => {
        enqueueActivity(event);
      },
    });
    if (!opened.ok) {
      await appendLifecycleEventAndPatchExecution({
        owner,
        store,
        runId,
        stageId,
        event: { event: "failed", reason: opened.reason },
        attemptCtx,
      });
      console.error(`Stage ${stageId} failed: ${opened.reason}`);
      return { ok: false, reason: opened.reason };
    }
    handle = opened.handle;
  }
  options.onHandle?.(handle);

  const stagePortLayer = stagePortFromInstance(agent);
  const closeHandle = (options?: StageHandleCloseOptions) =>
    runEffect(
      Effect.gen(function* () {
        const stagePort = yield* StagePortService;
        yield* stagePort.close(handle, options);
      }).pipe(Effect.provide(stagePortLayer)),
    ).catch(() => undefined);

  const onAbort = () => {
    void closeHandle();
  };
  const stoppedBy = (): { actor?: OperatorActor } => {
    const actor = abortSignal?.aborted ? options.stopActor?.() : undefined;
    return actor ? { actor } : {};
  };
  if (abortSignal?.aborted) onAbort();
  else abortSignal?.addEventListener("abort", onAbort, { once: true });

  let outcome: RunStageYieldLoopResult;
  try {
    const yieldLoop = async () =>
      runStageYieldLoop({
        owner,
        handle,
        runId,
        stageId,
        hitl,
        workerMode,
        store: workerMode ? store : undefined,
        attemptCtx,
        skipGates,
        gateContext: await stageGateContext({
          runDir: workspaceDir ?? store.getWorkspaceDir(runId),
          runId,
          stageId,
          browser: stage.browser,
        }),
      });
    outcome = await (functionScope !== undefined
      ? runWithFunctionChecks(functionScope, yieldLoop)
      : yieldLoop());
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    const synced = await runBeforeVerify(beforeVerify);
    const stopped = abortSignal?.aborted && typeof abortSignal.reason === "string" ? abortSignal.reason : undefined;
    const fullReason = stopped || (synced === undefined ? reason : `${reason}; ${synced}`);
    await activityChain;
    hitl?.clearLiveWait(runId, stageId);
    await appendLifecycleEventAndPatchExecution({
      owner,
      store,
      runId,
      stageId,
      event: { event: "failed", reason: fullReason, ...stoppedBy() },
      attemptCtx,
    });
    console.error(`Stage ${stageId} failed: ${fullReason}`);
    await closeHandle(isStageTimeoutReason(reason) ? { park: true } : undefined);
    return { ok: false, reason: fullReason };
  }

  const syncError = await runBeforeVerify(beforeVerify);
  if (syncError !== undefined) {
    const reason = syncError;
    if (isRunStageWaiting(outcome)) {
      await activityChain;
      hitl?.clearLiveWait(runId, stageId);
      await appendLifecycleEventAndPatchExecution({
        owner,
        store,
        runId,
        stageId,
        event: { event: "failed", reason },
        attemptCtx,
      });
      console.error(`Stage ${stageId} failed: ${reason}`);
      await closeHandle();
      return { ok: false, reason };
    }
    outcome = outcome.ok
      ? { ok: false, reason, ...(outcome.usage !== undefined ? { usage: outcome.usage } : {}) }
      : { ...outcome, reason: `${outcome.reason}; ${reason}` };
  }

  if (abortSignal?.aborted && !isRunStageWaiting(outcome)) {
    outcome = {
      ok: false,
      reason:
        typeof abortSignal.reason === "string" && abortSignal.reason !== ""
          ? abortSignal.reason
          : "stage aborted",
      ...(outcome.usage !== undefined ? { usage: outcome.usage } : {}),
    };
  }

  if (isRunStageWaiting(outcome)) {
    await activityChain;
    if (options.keepHandleOnWait === true) return { waiting: true };
    await closeHandle({ park: true });
    return { waiting: true };
  }

  try {
    let result: StageRunResult = outcome;
    if (outcome.ok) {
      try {
        result = await verifiedExecution.verify(outcome);
      } catch (error) {
        result = {
          ok: false,
          reason: `Completion verification errored: ${error instanceof Error ? error.message : String(error)}`,
          ...(outcome.usage !== undefined ? { usage: outcome.usage } : {}),
        };
      }
    }
    const finalized = await finalizeStageResult({
      owner,
      store,
      runId,
      stageId,
      result,
      activityChain,
      attemptCtx,
      browser: stage.browser !== undefined,
      stopActor: stoppedBy().actor,
    });
    if (
      finalized.ok &&
      finalized.envelope.status === "success" &&
      finalized.envelope.feedback_loop?.action !== "send_back"
    ) {
      await commitFunctionRoute({
        owner,
        store,
        dag,
        runId,
        stageId,
        attempt,
        envelope: finalized.envelope,
        projectRoot: factoryCwd,
        invoker: options.functionRouteInvoker,
        place: stageFunctionCallPlace({
          runWorkspaceDir: roots.runWorkspaceDir,
          stageId,
          attempt,
          checkoutRoot: roots.checkoutRoot,
          cwd: roots.cwd,
          containerName: roots.containerName,
          containerDockerBin: roots.containerDockerBin,
          synced: true,
        }),
      });
    }
    return finalized;
  } finally {
    abortSignal?.removeEventListener("abort", onAbort);
    const timedOut = isStageTimeoutReason(
      outcome.ok ? undefined : outcome.reason,
    );
    await closeHandle(timedOut ? { park: true } : undefined);
  }
}
