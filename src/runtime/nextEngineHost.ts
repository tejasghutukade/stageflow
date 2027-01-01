import type { StagePort } from "../agent/port.js";
import type { MemoryStorePort } from "../memory/store.js";
import type { ArtifactHostServices } from "../artifacts/bindingQuery.js";
import type { StageBrowserSupport } from "../browser/browserHost.js";
import type { ChannelHost } from "../channels/host.js";
import { foldRunState } from "../engine/decide.js";
import { NEXT_ENGINE_PROCESS_DROP, runEngine, type StageExecutorPort } from "../engine/engineLoop.js";
import { answerGate } from "../engine/gates.js";
import type { OperatorActor } from "../types/operatorActor.js";
import {
  abandonStage,
  decideFeedbackLoop,
  decideRecovery,
  resumeStage,
  retryStage,
} from "../engine/operatorActions.js";
import { EngineError } from "../engine/errors.js";
import type { RunEventStore } from "../engine/eventStore.js";
import { logger } from "../logging/logger.js";
import type { OwnerScope } from "../owner/ownerScope.js";
import type { RunPipelineDagSnapshot, RunStore } from "../runstore/port.js";
import { runEventStoreFromStore } from "../runstore/createStore.js";
import type { LoadedPipeline } from "../types/pipeline.js";
import type { TaskFile } from "../types/task.js";
import { engineActionFailure, type EngineActionFailure } from "./engineActionResult.js";
import { projectEngineEvents, projectingEventStore } from "./engineProjection.js";
import { createEngineRouteFunctions } from "./engineRouteFunctions.js";
import { createEngineStageExecutor, type EngineStageExecutorDeps } from "./engineStageExecutor.js";
import type { FunctionRouteInvoker } from "./functionRoute.js";
import type { PipelineRunResult } from "./pipelineRunner.js";
import type { StageExecutionMode } from "./stageConcurrency.js";
import type { StageProcessLauncher } from "./stageProcessLauncher.js";
import type { OperatorCatalog } from "./stageAttemptBootstrap.js";
import type { StageHitlController } from "../hitl/controller.js";
import { stageBindingEnvFromRun } from "./stageRoots.js";

const log = logger.child({ component: "runtime" });

export const NEXT_ENGINE_NEEDS_EVENTS =
  "next engine needs a run event store: this run store keeps none, and the Host was given none";

export type NextEngineRunContext = {
  owner: OwnerScope;
  runId: string;
  workspaceDir: string;
  pipelineId: string;
  revision: string | null;
  originalDag: RunPipelineDagSnapshot;
  loaded: LoadedPipeline;
  task: TaskFile;
  agent: StagePort;
  store: RunStore;
  maxActiveStages: number;
  skipGates?: boolean;
  executionMode: StageExecutionMode;
  factoryCwd: string;
  checkoutRoot?: string;
  hitl?: StageHitlController;
  operatorCatalog?: OperatorCatalog;
  browser?: StageBrowserSupport;
  artifacts?: ArtifactHostServices;
  /** Host memories. Default: the folders under `$STAGEFLOW_HOME`. */
  memories?: MemoryStorePort;
  channelHost?: ChannelHost;
  stageProcessLauncher?: StageProcessLauncher;
  functionRouteInvoker?: FunctionRouteInvoker;
  stageBinding: ReturnType<typeof stageBindingEnvFromRun>;
};

type Live = {
  ctx: NextEngineRunContext;
  controller: AbortController;
  events: RunEventStore;
  tail: Promise<void>;
  executor?: StageExecutorPort;
  /** Turns of the loop queued or running. */
  turns: number;
  /** Loops waiting on running attempts, woken when an operator action is appended. */
  nudged: Set<() => void>;
  /** Operators stopping this run or its stages, for the failures their stopped sessions record. */
  abandonActors: Map<string, OperatorActor>;
  cancelActor?: OperatorActor;
};

/**
 * One next-engine loop per run. Operator actions append to the log and wake the loop.
 * At most one `runEngine` for a run is in flight.
 */
export class NextEngineHost {
  private readonly live = new Map<string, Live>();

  /**
   * `events` picks the run event log for a run store. Default: the log the store keeps beside its rows
   * (the SQLite store's). A Host on other stores passes the `RunEventStore` it was given.
   */
  constructor(
    private readonly load: (owner: OwnerScope, runId: string) => Promise<NextEngineRunContext | undefined>,
    private readonly events: (store: RunStore) => RunEventStore | undefined = runEventStoreFromStore,
    /** Runs a turn of a run's loop as that owner's work, whoever woke the loop. */
    private readonly asOwner: <T>(owner: OwnerScope, turn: () => T) => T = (_owner, turn) => turn(),
  ) {}

  async run(ctx: NextEngineRunContext): Promise<PipelineRunResult> {
    this.remember(ctx);
    return this.drive(ctx.runId);
  }

  async resumeRunning(
    runs: ReadonlyArray<{ owner: OwnerScope; runId: string }>,
  ): Promise<Array<{ owner: OwnerScope; runId: string; done: Promise<PipelineRunResult> }>> {
    const started: Array<{ owner: OwnerScope; runId: string; done: Promise<PipelineRunResult> }> = [];
    for (const { owner, runId } of runs) {
      try {
        const ctx = await this.load(owner, runId);
        if (ctx === undefined) continue;
        this.remember(ctx);
        const done = this.drive(runId);
        void done.catch((error: unknown) => logDriveFailure(runId, error));
        started.push({ owner, runId, done });
      } catch (error) {
        log.child({ run_id: runId }).error(
          "engine.next_resume_skipped",
          `next engine resume skipped ${runId}: ${errorText(error)}`,
        );
      }
    }
    return started;
  }

  drop(): void {
    for (const live of this.live.values()) {
      if (!live.controller.signal.aborted) live.controller.abort(NEXT_ENGINE_PROCESS_DROP);
    }
  }

  /** Runs whose loop is working now, however it was woken. */
  drivingRunIds(): string[] {
    return [...this.live].filter(([, live]) => live.turns > 0).map(([runId]) => runId);
  }

  isNextRun(runId: string): boolean {
    return this.live.has(runId);
  }

  async retry(owner: OwnerScope, runId: string, stageId: string, wait = true, actor?: OperatorActor): Promise<{ ok: true; runId: string; stageId: string; attemptIndex: number } | EngineActionFailure> {
    const live = await this.ensure(owner, runId);
    if (live === undefined) return { ok: false, reason: `Run not found: ${runId}`, status: 404, code: "run_not_found" };
    const failed = await this.append(live, (events) =>
      retryStage({ store: events, owner: live.ctx.owner, runId, stageInstanceId: stageId, at: now(), ...by(actor) }),
    );
    if (failed) return failed;
    const latest = await live.ctx.store.getLatestStageExecution(owner, runId, stageId).catch(() => null);
    await this.follow(runId, wait);
    return { ok: true, runId, stageId, attemptIndex: (latest?.attempt ?? 0) + 1 };
  }

  async resume(owner: OwnerScope, runId: string, stageId: string, actor?: OperatorActor): Promise<{ ok: true; runId: string; stageId: string; attemptIndex: number } | EngineActionFailure> {
    const live = await this.ensure(owner, runId);
    if (live === undefined) return { ok: false, reason: `Run not found: ${runId}`, status: 404, code: "run_not_found" };
    const failed = await this.append(live, (events) =>
      resumeStage({ store: events, owner: live.ctx.owner, runId, stageInstanceId: stageId, at: now(), ...by(actor) }),
    );
    if (failed) return failed;
    const latest = await live.ctx.store.getLatestStageExecution(owner, runId, stageId).catch(() => null);
    await this.follow(runId, false);
    return { ok: true, runId, stageId, attemptIndex: latest?.attempt ?? 1 };
  }

  async abandon(owner: OwnerScope, runId: string, stageId: string, actor?: OperatorActor): Promise<{ ok: true; runId: string; stageId: string } | EngineActionFailure> {
    const live = await this.ensure(owner, runId);
    if (live === undefined) return { ok: false, reason: `Run not found: ${runId}`, status: 404, code: "run_not_found" };
    if (actor) live.abandonActors.set(stageId, actor);
    const failed = await this.append(live, (events) =>
      abandonStage({ store: events, owner: live.ctx.owner, runId, stageInstanceId: stageId, at: now(), ...by(actor) }),
    );
    if (failed) return failed;
    // The loop running the stage reads the abandon now and stops the stage's session.
    for (const wake of [...live.nudged]) wake();
    await this.follow(runId, false);
    return { ok: true, runId, stageId };
  }

  async recover(
    owner: OwnerScope,
    runId: string,
    stageId: string,
    action: "retry" | "stop",
    guidance?: string,
    actor?: OperatorActor,
  ): Promise<{ ok: true; runId: string; stageId: string; attemptIndex: number } | EngineActionFailure> {
    const live = await this.ensure(owner, runId);
    if (live === undefined) return { ok: false, reason: `Run not found: ${runId}`, status: 404, code: "run_not_found" };
    const failed = await this.append(live, (events) =>
      decideRecovery({
        store: events,
        owner: live.ctx.owner,
        runId,
        stageInstanceId: stageId,
        action,
        ...(guidance !== undefined ? { guidance } : {}),
        ...by(actor),
        at: now(),
      }),
    );
    if (failed) return failed;
    const latest = await live.ctx.store.getLatestStageExecution(owner, runId, stageId).catch(() => null);
    await this.follow(runId, false);
    return { ok: true, runId, stageId, attemptIndex: action === "stop" ? (latest?.attempt ?? 1) : (latest?.attempt ?? 0) + 1 };
  }

  async answer(
    owner: OwnerScope,
    runId: string,
    gateId: string,
    answer: unknown,
    actor?: OperatorActor,
  ): Promise<{ ok: true } | EngineActionFailure> {
    const live = await this.ensure(owner, runId);
    if (live === undefined) return { ok: false, reason: `Run not found: ${runId}`, status: 404, code: "run_not_found" };
    const failed = await this.append(live, (events) =>
      answerGate({ store: events, owner: live.ctx.owner, runId, gateId, answer, at: now(), ...by(actor) }),
    );
    if (failed) return failed;
    await this.follow(runId, false);
    return { ok: true };
  }

  async decideLoop(
    owner: OwnerScope,
    runId: string,
    sourceStageId: string,
    decision: "extend" | "continue" | "abandon",
    reason?: string,
    actor?: OperatorActor,
  ): Promise<{ ok: true; loopId: string } | EngineActionFailure> {
    const live = await this.ensure(owner, runId);
    if (live === undefined) return { ok: false, reason: `Run not found: ${runId}`, status: 404, code: "run_not_found" };
    const failed = await this.append(live, (events) =>
      decideFeedbackLoop({
        store: events,
        owner: live.ctx.owner,
        runId,
        sourceStageId,
        decision,
        ...(reason !== undefined ? { reason } : {}),
        ...by(actor),
        at: now(),
      }),
    );
    if (failed) return failed;
    await this.follow(runId, false);
    return { ok: true, loopId: `loop:${sourceStageId}` };
  }

  async cancel(owner: OwnerScope, runId: string, reason: string, actor?: OperatorActor): Promise<{ ok: true; runId: string } | EngineActionFailure> {
    const live = await this.ensure(owner, runId);
    if (live === undefined) return { ok: false, reason: `Run not found: ${runId}`, status: 404, code: "run_not_found" };
    await live.ctx.store.updateRunStatus(owner, runId, "cancelled");
    await live.ctx.store.setCancelReason(owner, runId, reason);
    live.cancelActor = actor;
    live.controller.abort(actor ? { cancelActor: actor } : undefined);
    await this.follow(runId, false);
    return { ok: true, runId };
  }

  private remember(ctx: NextEngineRunContext): Live {
    const existing = this.live.get(ctx.runId);
    if (existing !== undefined) {
      existing.ctx = ctx;
      return existing;
    }
    const created: Live = {
      ctx,
      controller: new AbortController(),
      events: this.openStore(ctx),
      tail: Promise.resolve(),
      turns: 0,
      nudged: new Set(),
      abandonActors: new Map(),
    };
    this.live.set(ctx.runId, created);
    return created;
  }

  /** The run's live loop when `owner` started it; another owner's run is not found. */
  private async ensure(owner: OwnerScope, runId: string): Promise<Live | undefined> {
    const existing = this.live.get(runId);
    if (existing !== undefined) return existing.ctx.owner.id === owner.id ? existing : undefined;
    const ctx = await this.load(owner, runId);
    if (ctx === undefined) return undefined;
    return this.remember(ctx);
  }

  private openStore(ctx: NextEngineRunContext): RunEventStore {
    const inner = this.events(ctx.store);
    if (inner === undefined) throw new Error(NEXT_ENGINE_NEEDS_EVENTS);
    return projectingEventStore(inner, async (owner, runId, batch) => {
      const started = await inner.read(owner, runId);
      let original = ctx.originalDag;
      for (const item of started) {
        if (item.event.type === "RunStarted") {
          original = item.event.dag;
          break;
        }
      }
      await projectEngineEvents({
        store: ctx.store,
        events: inner,
        owner,
        runId,
        originalDag: original,
        batch,
      });
    });
  }

  private follow(runId: string, wait: boolean): Promise<void> {
    const done = this.drive(runId).then(
      () => undefined,
      (error: unknown) => {
        logDriveFailure(runId, error);
        if (wait) throw error;
      },
    );
    if (wait) return done;
    void done;
    return Promise.resolve();
  }

  private async drive(runId: string): Promise<PipelineRunResult> {
    const live = this.live.get(runId);
    if (live === undefined) {
      return { ok: false, outcome: "failed", runId, runDir: "", reason: `Run not found: ${runId}` };
    }
    const turn = live.tail.then(() => this.asOwner(live.ctx.owner, () => this.once(live)));
    live.turns += 1;
    const settled = (): void => {
      live.turns -= 1;
    };
    live.tail = turn.then(settled, settled);
    return turn;
  }

  private async once(live: Live): Promise<PipelineRunResult> {
    const ctx = live.ctx;
    const deps: EngineStageExecutorDeps = {
      agent: ctx.agent,
      store: ctx.store,
      runId: ctx.runId,
      workspaceDir: ctx.workspaceDir,
      loaded: ctx.loaded,
      task: ctx.task,
      getDag: async () => (await ctx.store.readRunMeta(ctx.owner, ctx.runId)).pipeline_dag ?? ctx.originalDag,
      executionMode: ctx.executionMode,
      factoryCwd: ctx.factoryCwd,
      checkoutRoot: ctx.checkoutRoot,
      hitl: ctx.hitl,
      operatorCatalog: ctx.operatorCatalog,
      browser: ctx.browser,
      owner: ctx.owner,
      entryOwner: ctx.owner,
      artifacts: ctx.artifacts,
      memories: ctx.memories,
      channelHost: ctx.channelHost,
      skipGates: ctx.skipGates,
      stageProcessLauncher: ctx.stageProcessLauncher,
      functionRouteInvoker: ctx.functionRouteInvoker,
      stageBinding: ctx.stageBinding,
      abandonActor: (stageId) => live.abandonActors.get(stageId),
      cancelActor: () => live.cancelActor,
    };
    let status: "succeeded" | "failed" | "cancelled" | "waiting" | "recovery_pending";
    try {
      const prior = await live.events.read(ctx.owner, ctx.runId);
      let pipelineDag = ctx.originalDag;
      for (const item of prior) {
        if (item.event.type === "RunStarted") {
          pipelineDag = item.event.dag;
          break;
        }
      }
      await replayTerminalProjection(live, prior, pipelineDag);
      const result = await runEngine({
        owner: ctx.owner,
        runId: ctx.runId,
        pipeline: { dag: pipelineDag },
        pipelineId: ctx.pipelineId,
        revision: ctx.revision,
        store: live.events,
        executor: (live.executor ??= createEngineStageExecutor(deps)),
        routes: createEngineRouteFunctions({
          owner: ctx.owner,
          store: ctx.store,
          getDag: deps.getDag,
          projectRoot: ctx.factoryCwd,
          invoker: ctx.functionRouteInvoker,
        }),
        clock: now,
        maxActiveStages: ctx.maxActiveStages,
        signal: live.controller.signal,
        nudge: {
          subscribe: (listener) => {
            live.nudged.add(listener);
            return () => live.nudged.delete(listener);
          },
        },
        skipGates: ctx.skipGates === true,
      });
      status = result.status;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return { ok: false, outcome: "failed", runId: ctx.runId, runDir: ctx.workspaceDir, reason };
    }
    if (status === "waiting" || status === "recovery_pending") {
      return { ok: false, outcome: "waiting", runId: ctx.runId, runDir: ctx.workspaceDir };
    }
    if (status === "cancelled") {
      return { ok: false, outcome: "cancelled", runId: ctx.runId, runDir: ctx.workspaceDir };
    }
    if (status === "succeeded") {
      return { ok: true, outcome: "succeeded", runId: ctx.runId, runDir: ctx.workspaceDir };
    }
    const events = await live.events.read(ctx.owner, ctx.runId);
    const halt = [...events].reverse().find((item) => item.event.type === "SchedulingHalted");
    const folded = foldRunState(events);
    let failedStageId: string | undefined;
    let reason = halt?.event.type === "SchedulingHalted" ? halt.event.reason : undefined;
    for (const [id, inst] of folded.instances) {
      if (inst.state !== "failed" || inst.failure === undefined) continue;
      failedStageId ??= id;
      reason ??= inst.failure.reason;
    }
    return {
      ok: false,
      outcome: "failed",
      runId: ctx.runId,
      runDir: ctx.workspaceDir,
      ...(reason !== undefined ? { reason } : {}),
      ...(failedStageId !== undefined ? { failedStageId } : {}),
    };
  }

  private async append(live: Live, write: (events: RunEventStore) => Promise<void>): Promise<EngineActionFailure | undefined> {
    try {
      await write(live.events);
      return undefined;
    } catch (error) {
      if (error instanceof EngineError) return engineActionFailure(error);
      throw error;
    }
  }
}

function now(): string {
  return new Date().toISOString();
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function logDriveFailure(runId: string, error: unknown): void {
  log.child({ run_id: runId }).error(
    "engine.next_drive_failed",
    `next engine drive failed for ${runId}: ${errorText(error)}`,
  );
}

async function replayTerminalProjection(
  live: Live,
  prior: Awaited<ReturnType<RunEventStore["read"]>>,
  dag: RunPipelineDagSnapshot,
): Promise<void> {
  const folded = foldRunState(prior);
  if (folded.finished === undefined && !folded.cancelled) return;
  const meta = await live.ctx.store.readRunMeta(live.ctx.owner, live.ctx.runId).catch(() => undefined);
  if (meta?.status === "succeeded" || meta?.status === "failed" || meta?.status === "cancelled") return;
  const batch = prior
    .filter((item) => {
      const type = item.event.type;
      return (
        type === "RunFinished" ||
        type === "RunCancelled" ||
        type === "AttemptRejectedAfterSuccess" ||
        type === "StageSkipped" ||
        type === "StageAbandoned"
      );
    })
    .map((item) => ({ at: item.at, event: item.event }));
  if (batch.length === 0) return;
  await projectEngineEvents({
    store: live.ctx.store,
    events: live.events,
    owner: live.ctx.owner,
    runId: live.ctx.runId,
    originalDag: dag,
    batch,
  });
}

function by(actor: OperatorActor | undefined): { actor?: OperatorActor } {
  return actor === undefined ? {} : { actor };
}
