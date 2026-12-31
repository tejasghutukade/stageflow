import { getRequestOwner } from "../owner/context.js";
import type { MemoryStorePort } from "../memory/store.js";
import { Effect } from "effect";
import { runEffect } from "../effect/runEffect.js";
import { RunStoreService, runStoreFromInstance } from "../runstore/runStoreEffect.js";
import { existsSync } from "node:fs";
import type { StagePort, OpaqueAnswer } from "../agent/port.js";
import { fakeHitlResumePath } from "../agent/fakeAgent.js";
import { loadTaskFromYaml } from "../config/loadTask.js";
import { normalizeCatalogPath } from "../runstore/normalizeCatalogPath.js";
import { reloadPipelineForRun } from "./reloadRunCatalog.js";
import { readPinnedRevision } from "./runRevision.js";
import type { RunStore, RunMeta } from "../runstore/port.js";
import { definitionIdForInstance } from "../runstore/stageInstanceId.js";
import type { LoadedPipeline } from "../types/pipeline.js";
import type { TaskFile } from "../types/task.js";
import { WAIT_WITHOUT_WORKER_DISPATCH } from "../hitl/waitSupport.js";
import { resumeRun } from "./pipelineScheduler.js";
import type { StageExecutionMode } from "./stageConcurrency.js";
import type { StageProcessLauncher } from "./stageProcessLauncher.js";
import { prepareInprocessResumeEnv, stageCapabilityFailure } from "./inprocessStage.js";
import { secretUnavailableMessage } from "./resumeAttemptPrep.js";
import { defaultStageBrowserSupport } from "../browser/stageBrowserEnv.js";
import type { StageBrowserSupport } from "../browser/browserHost.js";
import type { OwnerScope } from "../owner/ownerScope.js";
import { storedBrowserOwners } from "./browserOwners.js";

function resumeEntryOwner(owner: OwnerScope | undefined): OwnerScope {
  return owner ?? getRequestOwner();
}
import type { ArtifactHostServices } from "../artifacts/bindingQuery.js";
import type { ChannelHost } from "../channels/host.js";
import { StageHitlController } from "../hitl/controller.js";
import { buildStageRoots, withResolvedAuthPath } from "./stageRoots.js";
import { runStage, isRunStageWaiting } from "./stageRunner.js";
import { attemptContext } from "./stageAttemptContext.js";
import {
  openStageAttempt,
  type OperatorCatalog,
} from "./stageAttemptBootstrap.js";

export type PreparedResumeContext = {
  /** The run's owner: every store call for the run passes it. */
  owner: OwnerScope;
  runId: string;
  stageId: string;
  opaqueAnswer: OpaqueAnswer;
  agent: StagePort;
  store: RunStore;
  hitl: StageHitlController;
  executionMode: StageExecutionMode;
  stageProcessLauncher?: StageProcessLauncher;
  cwd: string;
  factoryCwd?: string;
  maxActiveStagesPerRun: number;
  operatorCatalog?: OperatorCatalog;
  artifacts?: ArtifactHostServices;
  /** Host memories. Default: the folders under `$STAGEFLOW_HOME`. */
  memories?: MemoryStorePort;
  channelHost?: ChannelHost;
  browser?: StageBrowserSupport;
  entryOwner?: OwnerScope;
};

export type LoadedRunContext = {
  meta: RunMeta;
  taskYaml: string;
  task: TaskFile;
  loaded: LoadedPipeline;
  workspaceDir: string;
};

export async function loadRunContext(
  store: RunStore,
  owner: OwnerScope,
  runId: string,
  cwd: string,
): Promise<LoadedRunContext> {
  const meta = await runEffect(
    Effect.gen(function* () {
      const runStore = yield* RunStoreService;
      return yield* runStore.readRunMeta(owner, runId);
    }).pipe(Effect.provide(runStoreFromInstance(store))),
  );
  const pinned = await runEffect(
    Effect.tryPromise({
      try: () => readPinnedRevision(store, meta),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    }),
  );
  let loaded: LoadedPipeline;
  if (pinned) {
    loaded = pinned.revision.compiled.loaded;
  } else {
    // Runs created before the catalog_revision column existed, older inline runs, and
    // runs started on a pipeline outside the project root have no stored revision:
    // reload from the files, or from the stored inline body.
    loaded = await reloadPipelineForRun({
      ...meta,
      project_root: meta.project_root ?? normalizeCatalogPath(cwd),
    });
  }
  const taskYaml = await runEffect(
    Effect.gen(function* () {
      const runStore = yield* RunStoreService;
      return yield* runStore.readTaskYaml(owner, runId);
    }).pipe(Effect.provide(runStoreFromInstance(store))),
  );
  const task = loadTaskFromYaml(taskYaml, `run ${runId} task`);
  const workspaceDir = store.getWorkspaceDir(runId);
  return { meta, taskYaml, task, loaded, workspaceDir };
}

export async function reconstructAndContinue(
  ctx: PreparedResumeContext,
): Promise<{ ok: boolean; reason?: string }> {
  const { owner, runId, stageId, opaqueAnswer, agent, store, cwd } = ctx;

  try {
    const latestExecution = await runEffect(
      Effect.tryPromise({
        try: () => store.getLatestStageExecution(owner, runId, stageId),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      }),
    );
    const attemptCtx = attemptContext(latestExecution?.attempt ?? 1);
    const attemptOpt = attemptCtx.eventOptions();

    const { meta, task, loaded } = await loadRunContext(store, owner, runId, cwd);
    const factoryCwd = meta.project_root ?? ctx.factoryCwd ?? cwd;
    const definitionId = definitionIdForInstance(meta.pipeline_dag, stageId);
    const stageIndex = loaded.stages.findIndex((s) => s.id === definitionId);
    if (stageIndex < 0) {
      const reason = `Stage ${stageId} not in pipeline ${meta.pipeline_id}`;
      await runEffect(
        Effect.gen(function* () {
          const runStore = yield* RunStoreService;
          yield* runStore.appendStageEvent(
            owner,
            runId,
            stageId,
            {
              event: "failed",
              reason,
            },
            attemptOpt,
          );
          yield* runStore.updateRunStatus(owner, runId, "failed");
        }).pipe(Effect.provide(runStoreFromInstance(store))),
      );
      return { ok: false, reason };
    }
    const stage = loaded.stages[stageIndex]!;
    const dag = meta.pipeline_dag ?? loaded.dag;

    const capabilityFailure = await stageCapabilityFailure({
      stageId,
      stage,
      pipelineAgent: loaded.pipeline.agent,
      projectRoot: factoryCwd,
    });
    if (capabilityFailure !== undefined) {
      await runEffect(
        Effect.gen(function* () {
          const runStore = yield* RunStoreService;
          yield* runStore.appendStageEvent(owner, runId, stageId, { event: "failed", reason: capabilityFailure }, attemptOpt);
          yield* runStore.updateRunStatus(owner, runId, "failed");
        }).pipe(Effect.provide(runStoreFromInstance(store))),
      );
      return { ok: false, reason: capabilityFailure };
    }

    const workspaceDir = store.getWorkspaceDir(runId);
    const checkoutRoot = meta.checkout_root;
    const roots = withResolvedAuthPath(
      buildStageRoots(
        workspaceDir,
        stageId,
        checkoutRoot,
        attemptCtx,
      ),
      factoryCwd,
    );

    const fakeResume = fakeHitlResumePath(roots, stageId);
    const piSession = attemptCtx.sessionPath(workspaceDir, stageId);
    if (!existsSync(fakeResume) && !existsSync(piSession)) {
      const reason = "missing resume context for waiting stage";
      await runEffect(
        Effect.gen(function* () {
          const runStore = yield* RunStoreService;
          yield* runStore.appendStageEvent(
            owner,
            runId,
            stageId,
            {
              event: "failed",
              reason,
            },
            attemptOpt,
          );
          yield* runStore.updateRunStatus(owner, runId, "failed");
        }).pipe(Effect.provide(runStoreFromInstance(store))),
      );
      return { ok: false, reason };
    }

    let loopEnv: { env: Record<string, string>; cleanup: () => void } | undefined;
    if (ctx.executionMode === "inprocess") {
      try {
        loopEnv = await prepareInprocessResumeEnv({
          owner,
          store,
          runId,
          stageId,
          attempt: latestExecution?.attempt ?? 1,
          workspaceDir,
          meta,
          task,
          stage,
          dag,
          browser: (ctx.browser ??= defaultStageBrowserSupport(storedBrowserOwners(store, resumeEntryOwner(ctx.entryOwner)))),
        });
      } catch (err) {
        const reason = secretUnavailableMessage(err);
        await runEffect(
          Effect.gen(function* () {
            const runStore = yield* RunStoreService;
            yield* runStore.appendStageEvent(owner, runId, stageId, { event: "failed", reason }, attemptOpt);
            yield* runStore.updateRunStatus(owner, runId, "failed");
          }).pipe(Effect.provide(runStoreFromInstance(store))),
        );
        return { ok: false, reason };
      }
    }
    const execEnvFields = loopEnv !== undefined ? { stageEnv: loopEnv.env, execEnv: loopEnv.env } : {};

    const opened = await openStageAttempt({
      agent,
      store,
      owner,
      runId,
      stage,
      stageId,
      task,
      dag,
      checkoutRoot,
      workspaceDir,
      factoryCwd,
      attemptCtx,
      operatorCatalog: ctx.operatorCatalog,
      ...execEnvFields,
      ...(ctx.artifacts ? { artifacts: ctx.artifacts } : {}),
      ...(ctx.memories !== undefined ? { memories: ctx.memories } : {}),
      ...(ctx.channelHost ? { channelHost: ctx.channelHost } : {}),
      onActivity: (event) => {
        void store.appendStageEvent(owner, runId, stageId, event, attemptOpt);
      },
    });
    if (!opened.ok) {
      loopEnv?.cleanup();
      await runEffect(
        Effect.gen(function* () {
          const runStore = yield* RunStoreService;
          yield* runStore.appendStageEvent(
            owner,
            runId,
            stageId,
            {
              event: "failed",
              reason: opened.reason,
            },
            attemptOpt,
          );
          yield* runStore.updateRunStatus(owner, runId, "failed");
        }).pipe(Effect.provide(runStoreFromInstance(store))),
      );
      return { ok: false, reason: opened.reason };
    }

    opened.handle.deliverAnswer(opaqueAnswer);

    const result = await runStage({
      agent,
      store,
      owner,
      runId,
      stage,
      stageId,
      task,
      dag,
      checkoutRoot,
      workspaceDir,
      hitl: ctx.hitl,
      skipStarted: true,
      existingHandle: opened.handle,
      attemptCtx,
      factoryCwd,
      operatorCatalog: ctx.operatorCatalog,
      ...execEnvFields,
    });
    loopEnv?.cleanup();

    if (isRunStageWaiting(result)) {
      await runEffect(
        Effect.gen(function* () {
          const runStore = yield* RunStoreService;
          yield* runStore.updateRunStatus(owner, runId, "failed");
        }).pipe(Effect.provide(runStoreFromInstance(store))),
      );
      return {
        ok: false,
        reason: WAIT_WITHOUT_WORKER_DISPATCH,
      };
    }

    if (!result.ok) {
      await runEffect(
        Effect.gen(function* () {
          const runStore = yield* RunStoreService;
          yield* runStore.updateRunStatus(owner, runId, "failed");
        }).pipe(Effect.provide(runStoreFromInstance(store))),
      );
      return { ok: false, reason: result.reason };
    }

    const rest = await resumeRun({
      prepared: {
        task,
        loaded,
        run: { runId, workspaceDir, owner },
        agent,
        store,
        cwd: factoryCwd,
        projectRoot: factoryCwd,
        checkoutRoot,
        hitl: ctx.hitl,
        operatorCatalog: ctx.operatorCatalog,
        ...(ctx.browser !== undefined ? { browser: ctx.browser } : {}),
        ...(ctx.entryOwner !== undefined ? { entryOwner: ctx.entryOwner } : {}),
      },
      maxActiveStagesPerRun: ctx.maxActiveStagesPerRun,
      resumeFromStageId: stageId,
      initialPrior: result.envelope ?? null,
      executionMode: ctx.executionMode,
      stageProcessLauncher: ctx.stageProcessLauncher,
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
      const latestExecution = await runEffect(
        Effect.tryPromise({
          try: () => store.getLatestStageExecution(owner, runId, stageId),
          catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
        }),
      );
      const attemptCtx = attemptContext(latestExecution?.attempt ?? 1);
      const attemptOpt = attemptCtx.eventOptions();
      await runEffect(
        Effect.gen(function* () {
          const runStore = yield* RunStoreService;
          yield* runStore.appendStageEvent(
            owner,
            runId,
            stageId,
            {
              event: "failed",
              reason,
            },
            attemptOpt,
          );
          yield* runStore.updateRunStatus(owner, runId, "failed");
        }).pipe(Effect.provide(runStoreFromInstance(store))),
      );
    } catch {
      // ignore secondary failures
    }
    return { ok: false, reason };
  }
}
