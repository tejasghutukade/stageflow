import { Effect } from "effect";
import { runEffect } from "../effect/runEffect.js";
import { RunStoreService, runStoreFromInstance } from "../runstore/runStoreEffect.js";
import type { StagePort } from "../agent/port.js";
import type {
  RunPipelineDagSnapshot,
  RunStatus,
  RunStore,
} from "../runstore/port.js";
import type { PipelineRunResult } from "./pipelineRunner.js";
import {
  retryRun,
  type RetryMutationQueue,
  type SchedulerPreparedPipeline,
} from "./pipelineScheduler.js";
import type { SchedulingHalt } from "./workGate.js";
import { loadRunContext } from "./resumeReconstruct.js";
import type { StageExecutionMode } from "./stageConcurrency.js";
import type { StageBrowserSupport } from "../browser/browserHost.js";
import type { StageProcessLauncher } from "./stageProcessLauncher.js";
import type { StageHitlController } from "../hitl/controller.js";
import { syncRunStatusFromStages } from "./stageRecovery.js";
import { finishEngineShadow } from "./engineShadow.js";
import type { OperatorCatalog } from "./stageAttemptBootstrap.js";
import {
  assertStageRetryEligible,
  resumesRunOnStageRetry,
} from "./runActionEligibility.js";
import { defineErrorTag } from "../effect/errorTag.js";
import type { OwnerScope } from "../owner/ownerScope.js";
import { isRunClockTerminal } from "../runstore/runStatusClock.js";
import { sleepWithSignal } from "../effect/time.js";

export {
  assertStageRetryEligible,
  resumesRunOnStageRetry,
  succeededStageRetryBlocker,
} from "./runActionEligibility.js";

export class DuplicateRetryRootError extends Error {
  declare readonly _tag: "DuplicateRetryRootError";
  constructor(runId: string, stageId: string) {
    super(`Retry already in progress for run ${runId} stage ${stageId}`);
    this.name = "DuplicateRetryRootError";
  }
}

defineErrorTag(DuplicateRetryRootError, "DuplicateRetryRootError");

export class RetryCoordinatorInactiveError extends Error {
  declare readonly _tag: "RetryCoordinatorInactiveError";
  constructor(runId: string) {
    super(`Retry coordinator is not active for run ${runId}`);
    this.name = "RetryCoordinatorInactiveError";
  }
}

defineErrorTag(RetryCoordinatorInactiveError, "RetryCoordinatorInactiveError");

export class RetryRootWaitTimeoutError extends Error {
  declare readonly _tag: "RetryRootWaitTimeoutError";
  constructor(runId: string, stageId: string, attempt: number) {
    super(
      `Retry root wait timed out for run ${runId} stage ${stageId} attempt ${attempt}`,
    );
    this.name = "RetryRootWaitTimeoutError";
  }
}

defineErrorTag(RetryRootWaitTimeoutError, "RetryRootWaitTimeoutError");

type RootWaiter = {
  resolve: () => void;
  reject: (reason: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

type RunRetrySession = {
  activeRoots: Map<string, number>;
  orchestrationPromise: Promise<PipelineRunResult>;
  mutationQueue: RetryMutationQueue;
  rejectPendingEnqueues: (reason: Error) => void;
  terminalRoots: Set<string>;
  rootWaiters: Map<string, RootWaiter[]>;
  rejectPendingRootWaiters: (reason: Error) => void;
};

export type RunRetryCoordinatorStartOptions = {
  runId: string;
  roots: Map<string, number>;
  prepared: SchedulerPreparedPipeline;
  maxActiveStagesPerRun: number;
  executionMode?: StageExecutionMode;
  stageProcessLauncher?: StageProcessLauncher;
  onLoopTick?: () => void | Promise<void>;
  schedulingHalt?: SchedulingHalt;
};

export type RetryStageResult =
  | {
      ok: true;
      runId: string;
      stageId: string;
      attemptIndex: number;
      done?: Promise<PipelineRunResult>;
    }
  | { ok: false; reason: string; status?: number; code?: string };

export type RetryTrackingPort = {
  ensureResumeTracked(owner: OwnerScope, runId: string): Promise<
    | { ok: true; insertedForResume?: boolean }
    | { ok: false; reason: string }
  >;
  onOrchestrationStarted(
    runId: string,
    promise: Promise<PipelineRunResult>,
  ): void;
  rollbackStartTracking(
    owner: OwnerScope,
    runId: string,
    state: {
      insertedForResume: boolean;
      bumpedRunning: boolean;
      priorRunStatus: RunStatus;
    },
  ): Promise<void>;
};

export type RetryStageRequest = {
  owner: OwnerScope;
  runId: string;
  stageId: string;
  store: RunStore;
  agent: StagePort;
  cwd: string;
  operatorCatalog?: OperatorCatalog;
  browser?: StageBrowserSupport;
  maxActiveStagesPerRun: number;
  executionMode: StageExecutionMode;
  stageProcessLauncher?: StageProcessLauncher;
  hitl: StageHitlController;
  orchestrationConflict: boolean;
  tracking: RetryTrackingPort;
  awaitRoot?: boolean;
  beforeAttemptStart?: (attempt: number) => Promise<void>;
  /** The run's halt, read by the scheduler: an abandon or cancel of a retried stage is recorded through it. */
  schedulingHalt?: () => SchedulingHalt;
};

function mutationKey(stageId: string, attempt: number): string {
  return `${stageId}\0${attempt}`;
}

function rootWaitKey(runId: string, stageId: string, attempt: number): string {
  return `${runId}\0${stageId}\0${attempt}`;
}

export function readRetryRootWaitTimeoutMs(): number {
  const raw = process.env.STAGEFLOW_RETRY_ROOT_WAIT_TIMEOUT_MS;
  if (raw !== undefined && raw !== "") {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return 30 * 60 * 1000;
}

export const RETRY_WIND_DOWN_WAIT_MS = 5_000;

export function readRetryWindDownWaitMs(): number {
  const raw = process.env.STAGEFLOW_RETRY_ROOT_WAIT_TIMEOUT_MS;
  if (raw !== undefined && raw !== "") {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.min(parsed, RETRY_WIND_DOWN_WAIT_MS);
    }
  }
  return RETRY_WIND_DOWN_WAIT_MS;
}

async function waitForPersistedRunTerminal(
  store: RunStore,
  owner: OwnerScope,
  runId: string,
): Promise<void> {
  const deadline = Date.now() + readRetryWindDownWaitMs();
  while (Date.now() < deadline) {
    try {
      const meta = await store.readRunMeta(owner, runId);
      if (isRunClockTerminal(meta.status)) return;
    } catch {
      return;
    }
    await sleepWithSignal(20);
  }
}

function logRetryRoots(
  runId: string,
  size: number,
  action: "start" | "add" | "complete",
): void {
  console.info(
    JSON.stringify({ event: "retry_roots", runId, size, action }),
  );
}

function createMutationQueue(): {
  mutationQueue: RetryMutationQueue;
  rejectPendingEnqueues: (reason: Error) => void;
} {
  const pendingDeltas: Array<{ stageId: string; attempt: number }> = [];
  const waiters = new Map<
    string,
    Array<{ resolve: () => void; reject: (reason: Error) => void }>
  >();

  const rejectPendingEnqueues = (reason: Error) => {
    pendingDeltas.length = 0;
    for (const list of waiters.values()) {
      for (const waiter of list) {
        waiter.reject(reason);
      }
    }
    waiters.clear();
  };

  const mutationQueue: RetryMutationQueue = {
    enqueue(stageId, attempt) {
      return new Promise<void>((resolve, reject) => {
        pendingDeltas.push({ stageId, attempt });
        const key = mutationKey(stageId, attempt);
        const list = waiters.get(key) ?? [];
        list.push({ resolve, reject });
        waiters.set(key, list);
      });
    },
    drainPending(apply) {
      for (const delta of pendingDeltas.splice(0)) {
        apply(delta.stageId, delta.attempt);
        const key = mutationKey(delta.stageId, delta.attempt);
        const list = waiters.get(key);
        if (list !== undefined) {
          for (const waiter of list) {
            waiter.resolve();
          }
          waiters.delete(key);
        }
      }
    },
    pendingStageIds() {
      return new Set(pendingDeltas.map((delta) => delta.stageId));
    },
  };

  return { mutationQueue, rejectPendingEnqueues };
}

export class RunRetryCoordinator {
  private readonly sessions = new Map<string, RunRetrySession>();

  isActive(runId: string): boolean {
    return this.sessions.has(runId);
  }

  getOrchestrationPromise(runId: string): Promise<PipelineRunResult> | undefined {
    return this.sessions.get(runId)?.orchestrationPromise;
  }

  getActiveRoots(runId: string): ReadonlyMap<string, number> | undefined {
    return this.sessions.get(runId)?.activeRoots;
  }

  signalExternalRetryRootTerminal(runId: string, stageId: string): void {
    const session = this.sessions.get(runId);
    if (session === undefined) return;
    const attempt = session.activeRoots.get(stageId);
    if (attempt === undefined) return;
    const key = rootWaitKey(runId, stageId, attempt);
    if (session.terminalRoots.has(key)) return;
    session.terminalRoots.add(key);
    const list = session.rootWaiters.get(key);
    if (list === undefined) return;
    for (const waiter of list) {
      clearTimeout(waiter.timer);
      waiter.resolve();
    }
    session.rootWaiters.delete(key);
  }

  start(options: RunRetryCoordinatorStartOptions): void {
    const { runId, roots } = options;
    if (this.sessions.has(runId)) {
      throw new Error(`Retry coordinator already active for run ${runId}`);
    }

    const activeRoots = new Map(roots);
    const { mutationQueue, rejectPendingEnqueues } = createMutationQueue();
    const store = options.prepared.store;
    const { owner } = options.prepared.run;
    const terminalRoots = new Set<string>();
    const rootWaiters = new Map<string, RootWaiter[]>();

    const resolveRootWaiters = (key: string) => {
      const list = rootWaiters.get(key);
      if (list === undefined) return;
      for (const waiter of list) {
        clearTimeout(waiter.timer);
        waiter.resolve();
      }
      rootWaiters.delete(key);
    };

    const rejectPendingRootWaiters = (reason: Error) => {
      for (const list of rootWaiters.values()) {
        for (const waiter of list) {
          clearTimeout(waiter.timer);
          waiter.reject(reason);
        }
      }
      rootWaiters.clear();
    };

    const orchestrationPromise = retryRun({
      prepared: options.prepared,
      retryRoots: activeRoots,
      maxActiveStagesPerRun: options.maxActiveStagesPerRun,
      executionMode: options.executionMode,
      stageProcessLauncher: options.stageProcessLauncher,
      mutationQueue,
      onLoopTick: options.onLoopTick,
      ...(options.schedulingHalt ? { schedulingHalt: options.schedulingHalt } : {}),
      onRetryRootTerminal: (stageId, attempt) => {
        const key = rootWaitKey(runId, stageId, attempt);
        terminalRoots.add(key);
        resolveRootWaiters(key);
      },
    }).finally(async () => {
      try {
        await syncRunStatusFromStages(store, owner, runId);
      } catch {
        // ignore secondary failures
      }
      logRetryRoots(runId, activeRoots.size, "complete");
      rejectPendingRootWaiters(new RetryCoordinatorInactiveError(runId));
      rejectPendingEnqueues(new RetryCoordinatorInactiveError(runId));
      this.sessions.delete(runId);
      finishEngineShadow(runId);
    });

    this.sessions.set(runId, {
      activeRoots,
      orchestrationPromise,
      mutationQueue,
      rejectPendingEnqueues,
      terminalRoots,
      rootWaiters,
      rejectPendingRootWaiters,
    });
    logRetryRoots(runId, activeRoots.size, "start");
  }

  async addRoot(runId: string, stageId: string, attempt: number): Promise<void> {
    const session = this.sessions.get(runId);
    if (session === undefined) {
      throw new RetryCoordinatorInactiveError(runId);
    }
    if (session.activeRoots.has(stageId)) {
      throw new DuplicateRetryRootError(runId, stageId);
    }
    session.activeRoots.set(stageId, attempt);
    await session.mutationQueue.enqueue(stageId, attempt);
    logRetryRoots(runId, session.activeRoots.size, "add");
  }

  async retryStage(req: RetryStageRequest): Promise<RetryStageResult> {
    const { owner, runId, stageId, store, tracking } = req;

    let detail;
    let metaStatus: RunStatus;
    let dag: RunPipelineDagSnapshot | undefined;
    try {
      detail = await store.readRun(owner, runId);
      const meta = await store.readRunMeta(owner, runId);
      metaStatus = meta.status ?? detail.status;
      dag = meta.pipeline_dag;
    } catch {
      return {
        ok: false,
        reason: `Run not found: ${runId}`,
        status: 404,
        code: "run_not_found",
      };
    }

    const recoveryActive = this.isActive(runId);

    let eligibility = assertStageRetryEligible(detail, stageId, {
      recoveryActive,
      persistedStatus: metaStatus,
      ...(dag !== undefined ? { dag } : {}),
    });
    if (
      !eligibility.ok &&
      eligibility.code === "run_not_retryable" &&
      metaStatus === "running" &&
      !recoveryActive &&
      detail.stages.find((stage) => stage.stage_id === stageId)?.status === "failed" &&
      !detail.stages.some(
        (stage) => stage.status === "running" || stage.status === "waiting_for_input",
      )
    ) {
      await waitForPersistedRunTerminal(store, owner, runId);
      try {
        detail = await store.readRun(owner, runId);
        const meta = await store.readRunMeta(owner, runId);
        metaStatus = meta.status ?? detail.status;
        dag = meta.pipeline_dag;
      } catch {
        return {
          ok: false,
          reason: `Run not found: ${runId}`,
          status: 404,
          code: "run_not_found",
        };
      }
      eligibility = assertStageRetryEligible(detail, stageId, {
        recoveryActive,
        persistedStatus: metaStatus,
        ...(dag !== undefined ? { dag } : {}),
      });
    }
    if (!eligibility.ok) {
      return {
        ok: false,
        reason: eligibility.reason,
        status: eligibility.status,
        code: eligibility.code,
      };
    }

    if (recoveryActive) {
      if (this.getActiveRoots(runId)?.has(stageId)) {
        return {
          ok: false,
          reason: `Retry already in progress for run ${runId} stage ${stageId}`,
          status: 409,
          code: "retry_in_progress",
        };
      }
    }

    if (!recoveryActive && req.orchestrationConflict) {
      return {
        ok: false,
        reason: `Run ${runId} already has active orchestration`,
        status: 409,
        code: "run_not_retryable",
      };
    }

    const priorRunStatus = metaStatus;
    let insertedForResume = false;
    let bumpedRunning = false;
    let startedAttempt: number | undefined;

    try {
      if (!recoveryActive) {
        const tracked = await tracking.ensureResumeTracked(owner, runId);
        if (!tracked.ok) {
          return {
            ok: false,
            reason: tracked.reason,
            status: 409,
          };
        }
        insertedForResume = tracked.insertedForResume === true;

        if (resumesRunOnStageRetry(priorRunStatus)) {
          await runEffect(
            Effect.gen(function* () {
              const runStore = yield* RunStoreService;
              yield* runStore.updateRunStatus(owner, runId, "running");
            }).pipe(Effect.provide(runStoreFromInstance(store))),
          );
          bumpedRunning = true;
        }
      }

      const existingAttempts = await runEffect(
        Effect.gen(function* () {
          const runStore = yield* RunStoreService;
          return yield* runStore.countStageAttempts(owner, runId, stageId);
        }).pipe(Effect.provide(runStoreFromInstance(store))),
      );
      if (existingAttempts === 0) {
        const snap = detail.stages.find((s) => s.stage_id === stageId);
        if (
          snap &&
          (snap.status === "failed" || snap.status === "succeeded")
        ) {
          await store.createStageExecution(owner, runId, stageId);
        }
      }
      const execution = await store.createStageExecution(owner, runId, stageId);
      startedAttempt = execution.attempt;
      await req.beforeAttemptStart?.(execution.attempt);

      const { meta, task, loaded, workspaceDir } = await loadRunContext(
        store,
        owner,
        runId,
        req.cwd,
      );

      const prepared = {
        task,
        loaded,
        run: { runId, workspaceDir, owner },
        agent: req.agent,
        store,
        cwd: req.cwd,
        checkoutRoot: meta.checkout_root,
        hitl: req.hitl,
        operatorCatalog: req.operatorCatalog,
        ...(req.browser !== undefined ? { browser: req.browser } : {}),
      };

      if (this.isActive(runId)) {
        await this.addRoot(runId, stageId, execution.attempt);
      } else {
        this.start({
          runId,
          roots: new Map([[stageId, execution.attempt]]),
          prepared,
          maxActiveStagesPerRun: req.maxActiveStagesPerRun,
          executionMode: req.executionMode,
          stageProcessLauncher: req.stageProcessLauncher,
          ...(req.schedulingHalt ? { schedulingHalt: req.schedulingHalt() } : {}),
        });
        const orchestrationPromise = this.getOrchestrationPromise(runId);
        if (orchestrationPromise !== undefined) {
          tracking.onOrchestrationStarted(runId, orchestrationPromise);
        }
      }

      if (req.awaitRoot !== false) {
        await this.waitForRoot(runId, stageId, store);
      }

      return {
        ok: true,
        runId,
        stageId,
        attemptIndex: execution.attempt,
        done: this.getOrchestrationPromise(runId),
      };
    } catch (err) {
      if (
        err instanceof RetryRootWaitTimeoutError &&
        this.isActive(runId) &&
        startedAttempt !== undefined
      ) {
        return {
          ok: true,
          runId,
          stageId,
          attemptIndex: startedAttempt,
          done: this.getOrchestrationPromise(runId),
        };
      }
      await tracking.rollbackStartTracking(owner, runId, {
        insertedForResume,
        bumpedRunning,
        priorRunStatus,
      });
      if (err instanceof DuplicateRetryRootError) {
        return { ok: false, reason: err.message, status: 409 };
      }
      const reason = err instanceof Error ? err.message : String(err);
      return { ok: false, reason, status: 500 };
    }
  }

  async waitForRoot(
    runId: string,
    stageId: string,
    _store: RunStore,
  ): Promise<void> {
    const session = this.sessions.get(runId);
    if (session === undefined) {
      throw new RetryCoordinatorInactiveError(runId);
    }
    const expectedAttempt = session.activeRoots.get(stageId);
    if (expectedAttempt === undefined) {
      throw new Error(`Retry root not registered for stage ${stageId}`);
    }

    const key = rootWaitKey(runId, stageId, expectedAttempt);
    if (session.terminalRoots.has(key)) {
      return;
    }

    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        const list = session.rootWaiters.get(key);
        if (list !== undefined) {
          const remaining = list.filter((waiter) => waiter.timer !== timer);
          if (remaining.length === 0) {
            session.rootWaiters.delete(key);
          } else {
            session.rootWaiters.set(key, remaining);
          }
        }
        reject(new RetryRootWaitTimeoutError(runId, stageId, expectedAttempt));
      }, readRetryRootWaitTimeoutMs());

      const waiter: RootWaiter = { resolve, reject, timer };
      const list = session.rootWaiters.get(key) ?? [];
      list.push(waiter);
      session.rootWaiters.set(key, list);
    });
  }
}
