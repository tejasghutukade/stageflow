import { getRequestOwner } from "../owner/context.js";
import type { MemoryStorePort } from "../memory/store.js";
import { Effect } from "effect";
import { runEffect } from "../effect/runEffect.js";
import { RunStoreService, runStoreFromInstance } from "../runstore/runStoreEffect.js";
import { existsSync } from "node:fs";
import type { StagePort } from "../agent/port.js";
import { fakeHitlResumePath } from "../agent/fakeAgent.js";
import { definitionIdForInstance } from "../runstore/stageInstanceId.js";
import type { RunStore } from "../runstore/port.js";
import { attemptSessionPath } from "../runstore/workspaceLayout.js";
import {
  defaultStageBrowserSupport,
  resolveStageBrowserEnv,
} from "../browser/stageBrowserEnv.js";
import type { StageBrowserSupport } from "../browser/browserHost.js";
import type { ArtifactHostServices } from "../artifacts/bindingQuery.js";
import type { ChannelHost } from "../channels/host.js";
import { runOwnerScope } from "../browser/ownerScope.js";
import { ownerScope, type OwnerScope } from "../owner/ownerScope.js";
import { storedBrowserOwners } from "./browserOwners.js";

function requiredEntryOwner(owner: OwnerScope | undefined): OwnerScope {
  return owner ?? getRequestOwner();
}
import type { OperatorActor } from "../types/operatorActor.js";
import { isHumanLoginStage } from "../browser/humanLogin.js";
import { createRunLiveness } from "../browser/runLiveness.js";
import { acquireStageProfile } from "../browser/stageProfileLock.js";
import { teardownRunBrowsers, teardownStageBrowser } from "../browser/browserTeardown.js";
import { WAIT_WITHOUT_WORKER_DISPATCH } from "../hitl/waitSupport.js";
import { resumeRun, writeTerminalRunStatus } from "./pipelineScheduler.js";
import { syncRunStatusFromStages } from "./stageRecovery.js";
import { loadRunContext } from "./resumeReconstruct.js";
import type { StageExecutionMode } from "./stageConcurrency.js";
import { prepareInprocessResumeEnv, stageCapabilityFailure, stageRunsInWorker } from "./inprocessStage.js";
import type { StageProcessLauncher } from "./stageProcessLauncher.js";
import { StageHitlController } from "../hitl/controller.js";
import { isRunStageWaiting, runStage } from "./stageRunner.js";
import { attemptContext } from "./stageAttemptContext.js";
import {
  openStageAttempt,
  type OperatorCatalog,
} from "./stageAttemptBootstrap.js";
import { buildStageRoots, stageBindingEnvFromRun, withResolvedAuthPath } from "./stageRoots.js";
import {
  prepareResumeAttemptHome,
  secretUnavailableMessage,
} from "./resumeAttemptPrep.js";
import type { StageEnvelope } from "../types/envelope.js";
import {
  isStageTimeoutReason,
  lastFailedReason,
} from "../agent/stageTimeout.js";
import { deriveExecutionPatchFromEvent } from "../runstore/stageExecution.js";

export type ResumeTimedOutContext = {
  /** The run's owner: every store call for the run passes it. */
  owner: OwnerScope;
  runId: string;
  stageId: string;
  agent: StagePort;
  store: RunStore;
  hitl: StageHitlController;
  executionMode: StageExecutionMode;
  stageProcessLauncher?: StageProcessLauncher;
  cwd: string;
  factoryCwd?: string;
  maxActiveStagesPerRun: number;
  operatorCatalog?: OperatorCatalog;
  browser?: StageBrowserSupport;
  entryOwner?: OwnerScope;
  artifacts?: ArtifactHostServices;
  /** Host memories. Default: the folders under `$STAGEFLOW_HOME`. */
  memories?: MemoryStorePort;
  channelHost?: ChannelHost;
  /** The operator who asked for the resume. */
  actor?: OperatorActor;
  /** Set when an operator abandoned the stage, so its failure is recorded as that. */
  abandoned?: () => { reason: string; actor?: OperatorActor } | undefined;
};

export function assertResumableStage(
  status: string,
  events: ReadonlyArray<{ event: string; reason?: string }>,
): { ok: true } | { ok: false; reason: string; status: 409 } {
  if (status === "interrupted") {
    return { ok: true };
  }
  if (status !== "failed") {
    return {
      ok: false,
      reason: `Stage is not resumable (status=${status})`,
      status: 409,
    };
  }
  if (!isStageTimeoutReason(lastFailedReason(events))) {
    return {
      ok: false,
      reason: "Stage did not fail due to timeout; use retry to start a new attempt",
      status: 409,
    };
  }
  return { ok: true };
}

export async function reconstructTimedOutAndContinue(
  ctx: ResumeTimedOutContext,
): Promise<{ ok: boolean; reason?: string }> {
  const { owner, runId, stageId, agent, store, cwd } = ctx;
  const factoryCwd = ctx.factoryCwd ?? cwd;

  try {
    const latestExecution = await store.getLatestStageExecution(owner, runId, stageId);
    const attempt = latestExecution?.attempt ?? 1;
    const attemptCtx = attemptContext(attempt);
    const attemptOpt = attemptCtx.eventOptions();

    const { meta, task, loaded } = await loadRunContext(store, owner, runId, cwd);
    const definitionId = definitionIdForInstance(meta.pipeline_dag, stageId);
    const stageIndex = loaded.stages.findIndex((s) => s.id === definitionId);
    if (stageIndex < 0) {
      const reason = `Stage ${stageId} not in pipeline ${meta.pipeline_id}`;
      await store.appendStageEvent(
        owner,
        runId,
        stageId,
        { event: "failed", reason },
        attemptOpt,
      );
      await runEffect(
        Effect.gen(function* () {
          const runStore = yield* RunStoreService;
          yield* runStore.updateRunStatus(owner, runId, "failed");
        }).pipe(Effect.provide(runStoreFromInstance(store))),
      );
      return { ok: false, reason };
    }
    const stage = loaded.stages[stageIndex]!;
    const dag = meta.pipeline_dag ?? loaded.dag;
    const workspaceDir = store.getWorkspaceDir(runId);
    const checkoutRoot = meta.checkout_root;
    const roots = withResolvedAuthPath(
      buildStageRoots(workspaceDir, stageId, checkoutRoot, attemptCtx),
      factoryCwd,
    );

    const sessionFile = attemptSessionPath(workspaceDir, stageId, attempt);
    const fakeResume = fakeHitlResumePath(roots, stageId);
    if (!existsSync(sessionFile) && !existsSync(fakeResume)) {
      return {
        ok: false,
        reason: "missing session to resume; use retry to start a new attempt",
      };
    }

    const resumed = { event: "resumed" as const, ...(ctx.actor ? { actor: ctx.actor } : {}) };
    await store.appendStageEvent(owner, runId, stageId, resumed, attemptOpt);
    try {
      const execution = await store.getStageExecution(owner, runId, stageId, attempt);
      const patch = deriveExecutionPatchFromEvent(resumed, execution);
      if (Object.keys(patch).length > 0) {
        await store.updateStageExecution(owner, runId, stageId, attempt, patch);
      }
    } catch {
      // no execution row yet
    }
    await runEffect(
      Effect.gen(function* () {
        const runStore = yield* RunStoreService;
        yield* runStore.updateRunStatus(owner, runId, "running");
      }).pipe(Effect.provide(runStoreFromInstance(store))),
    );

  async function continueAfterStageSuccess(
    resultEnvelope: StageEnvelope | undefined,
  ): Promise<{ ok: boolean; reason?: string }> {
    const rest = await resumeRun({
      prepared: {
        task,
        loaded,
        run: { runId, workspaceDir, owner },
        agent,
        store,
        cwd,
        projectRoot: factoryCwd,
        checkoutRoot,
        hitl: ctx.hitl,
        operatorCatalog: ctx.operatorCatalog,
        ...(ctx.browser !== undefined ? { browser: ctx.browser } : {}),
        ...(ctx.entryOwner !== undefined ? { entryOwner: ctx.entryOwner } : {}),
        ...(ctx.artifacts ? { artifacts: ctx.artifacts } : {}),
        ...(ctx.memories !== undefined ? { memories: ctx.memories } : {}),
        ...(ctx.channelHost ? { channelHost: ctx.channelHost } : {}),
      },
      maxActiveStagesPerRun: ctx.maxActiveStagesPerRun,
      resumeFromStageId: stageId,
      initialPrior: resultEnvelope ?? null,
      executionMode: ctx.executionMode,
      stageProcessLauncher: ctx.stageProcessLauncher,
    });
    if (rest.outcome === "failed") {
      return { ok: false, reason: rest.reason };
    }
    return { ok: true };
  }

    const capabilityFailure = await stageCapabilityFailure({
      stageId,
      stage,
      pipelineAgent: loaded.pipeline.agent,
      projectRoot: factoryCwd,
    });
    if (capabilityFailure !== undefined) {
      await store.appendStageEvent(
        owner,
        runId,
        stageId,
        { event: "failed", reason: capabilityFailure },
        attemptOpt,
      );
      await runEffect(
        Effect.gen(function* () {
          const runStore = yield* RunStoreService;
          yield* runStore.updateRunStatus(owner, runId, "failed");
        }).pipe(Effect.provide(runStoreFromInstance(store))),
      );
      return { ok: false, reason: capabilityFailure };
    }

    if (
      await stageRunsInWorker(ctx.executionMode, {
        stage,
        pipelineAgent: loaded.pipeline.agent,
        projectRoot: factoryCwd,
      })
    ) {
      const launcher = ctx.stageProcessLauncher;
      if (!launcher) {
        const reason = "stage process launcher is not configured";
        await store.appendStageEvent(
          owner,
          runId,
          stageId,
          { event: "failed", reason },
          attemptOpt,
        );
        await runEffect(
          Effect.gen(function* () {
            const runStore = yield* RunStoreService;
            yield* runStore.updateRunStatus(owner, runId, "failed");
          }).pipe(Effect.provide(runStoreFromInstance(store))),
        );
        return { ok: false, reason };
      }
      const browser = (ctx.browser ??= defaultStageBrowserSupport(storedBrowserOwners(store, requiredEntryOwner(ctx.entryOwner))));
      let prep;
      try {
        prep = await prepareResumeAttemptHome({
          workspaceDir,
          stageId,
          attempt,
          secrets: stage.secrets,
          hostEnv: process.env,
          owner,
          logContext: { run_id: runId, stage_id: stageId },
        });
      } catch (err) {
        const reason = secretUnavailableMessage(err);
        await store.appendStageEvent(
          owner,
          runId,
          stageId,
          { event: "failed", reason },
          attemptOpt,
        );
        await runEffect(
          Effect.gen(function* () {
            const runStore = yield* RunStoreService;
            yield* runStore.updateRunStatus(owner, runId, "failed");
          }).pipe(Effect.provide(runStoreFromInstance(store))),
        );
        return { ok: false, reason };
      }

      const stageBinding = stageBindingEnvFromRun({
        meta,
        task,
        runWorkspaceDir: workspaceDir,
        hostEnv: process.env,
      });

      try {
        if (stage.browser?.profile !== undefined) {
          const acquired = await acquireStageProfile(browser, {
            scope: await runOwnerScope(browser, { runId }),
            profile: stage.browser.profile,
            owner: { runId, stageId },
            isRunLive: createRunLiveness(store),
            halted: () => true,
          });
          if (acquired === "halted") {
            throw new Error(
              `browser profile "${stage.browser.profile}" is held by another run`,
            );
          }
        }
        let browserEnv: Record<string, string> | undefined;
        try {
          browserEnv = await resolveStageBrowserEnv(browser, {
            runId,
            stageId,
            scope: await runOwnerScope(browser, { runId }),
            runDir: workspaceDir,
            browser: stage.browser,
            attempt,
            humanLogin: isHumanLoginStage(dag, definitionId, stage.browser),
            resuming: true,
          });
        } catch (err) {
          prep.cleanup();
          throw err;
        }

        const launchResult = await launcher
          .launch({
            runId,
            stageId,
            owner: ownerScope(meta.ownerScope),
            rootDir: factoryCwd,
            factoryCwd,
            pipelineId: meta.pipeline_id,
            stage,
            workspaceDir,
            ...(browserEnv !== undefined ? { browserEnv } : {}),
            mode: "timeout_resume",
            attempt,
            sessionFilePath: sessionFile,
            env: stageBinding.env,
            bindingKind: stageBinding.kind,
            grants: prep.grants,
            attemptHome: prep.attemptHome,
            model: stage.model,
            ...(ctx.operatorCatalog !== undefined
              ? { operatorCatalog: ctx.operatorCatalog }
              : {}),
          })
          .finally(() => {
            prep.cleanup();
          });

        if (launchResult.type === "waiting") {
          return { ok: true };
        }

        await teardownStageBrowser(browser, {
          runId,
          runDir: workspaceDir,
          stageId,
          events: () => store.listStageEvents(owner, runId, stageId),
        }).catch(() => undefined);

        if (launchResult.type === "failed") {
          const recorded = await store.listStageEvents(owner, runId, stageId, attempt);
          if (!recorded.some((event) => event.event === "failed")) {
            const stopped = ctx.abandoned?.();
            await store.appendStageEvent(
              owner,
              runId,
              stageId,
              {
                event: "failed",
                reason: stopped?.reason ?? launchResult.reason,
                ...(launchResult.providerError !== undefined ? { provider_error: launchResult.providerError } : {}),
                ...(stopped?.actor ? { actor: stopped.actor } : {}),
              },
              attemptOpt,
            );
          }
          // Same rules as an answer resume: a cancelled run stays cancelled, and a stage that ends while siblings
          // still run (an abandon) leaves the run status to the stages and the siblings' browsers alone.
          const siblingsLive = (await store.readRun(owner, runId)).stages.some(
            (snap) =>
              snap.stage_id !== stageId &&
              (snap.status === "running" || snap.status === "waiting_for_input"),
          );
          if (siblingsLive) {
            await syncRunStatusFromStages(store, owner, runId);
          } else {
            await writeTerminalRunStatus(store, owner, runId, "failed");
            await teardownRunBrowsers(browser, {
              runId,
              runDir: workspaceDir,
              events: (id) => store.listStageEvents(owner, runId, id),
            }).catch(() => undefined);
          }
          return { ok: false, reason: launchResult.reason };
        }

        let initialPrior: StageEnvelope | null = null;
        try {
          initialPrior = await store.readEnvelope(owner, runId, stageId);
        } catch {
          // downstream resume may read envelope from store
        }
        return continueAfterStageSuccess(initialPrior ?? undefined);
      } catch (err) {
        prep.cleanup();
        throw err;
      }
    }

    let loopEnv: { env: Record<string, string>; cleanup: () => void } | undefined;
    if (ctx.executionMode === "inprocess") {
      try {
        loopEnv = await prepareInprocessResumeEnv({
          owner,
          store,
          runId,
          stageId,
          attempt,
          workspaceDir,
          meta,
          task,
          stage,
          dag,
          browser: (ctx.browser ??= defaultStageBrowserSupport(storedBrowserOwners(store, requiredEntryOwner(ctx.entryOwner)))),
        });
      } catch (err) {
        const reason = secretUnavailableMessage(err);
        await store.appendStageEvent(owner, runId, stageId, { event: "failed", reason }, attemptOpt);
        await runEffect(
          Effect.gen(function* () {
            const runStore = yield* RunStoreService;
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
      ...(ctx.artifacts ? { artifacts: ctx.artifacts } : {}),
      ...(ctx.memories !== undefined ? { memories: ctx.memories } : {}),
      ...execEnvFields,
      sessionMode: "timeout_resume",
      resumeToken: sessionFile,
      onActivity: (event) => {
        void store.appendStageEvent(owner, runId, stageId, event, attemptOpt);
      },
    });
    if (!opened.ok) {
      loopEnv?.cleanup();
      await store.appendStageEvent(
        owner,
        runId,
        stageId,
        { event: "failed", reason: opened.reason },
        attemptOpt,
      );
      await runEffect(
        Effect.gen(function* () {
          const runStore = yield* RunStoreService;
          yield* runStore.updateRunStatus(owner, runId, "failed");
        }).pipe(Effect.provide(runStoreFromInstance(store))),
      );
      return { ok: false, reason: opened.reason };
    }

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
      ...(ctx.artifacts ? { artifacts: ctx.artifacts } : {}),
      ...(ctx.memories !== undefined ? { memories: ctx.memories } : {}),
      ...execEnvFields,
      sessionMode: "timeout_resume",
      resumeToken: sessionFile,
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

    return continueAfterStageSuccess(result.envelope);
  } catch (err) {
    const reason =
      err instanceof Error ? err.message : `timeout resume failed: ${String(err)}`;
    try {
      const latestExecution = await store.getLatestStageExecution(owner, runId, stageId);
      const attemptCtx = attemptContext(latestExecution?.attempt ?? 1);
      await store.appendStageEvent(
        owner,
        runId,
        stageId,
        { event: "failed", reason },
        attemptCtx.eventOptions(),
      );
      await runEffect(
        Effect.gen(function* () {
          const runStore = yield* RunStoreService;
          yield* runStore.updateRunStatus(owner, runId, "failed");
        }).pipe(Effect.provide(runStoreFromInstance(store))),
      );
    } catch {
      // ignore secondary failures
    }
    return { ok: false, reason };
  }
}
