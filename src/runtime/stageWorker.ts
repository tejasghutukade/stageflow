import { runInHost, runWithOwner } from "../owner/context.js";
import { ownerScope } from "../owner/ownerScope.js";
import { Effect } from "effect";
import { runEffect } from "../effect/runEffect.js";
import { resolveStagePort } from "../agent/resolveStagePort.js";
import { withStageBuiltinTools } from "../agent/port.js";
import { asAgentBackendId } from "../agent/agentBackend.js";
import { loadStageflowManifestOutcome } from "../config/loadStageflowManifest.js";
import { loadNamedSecretsFromAttemptDir } from "../logging/namedSecrets.js";
import { definitionIdForInstance } from "../runstore/stageInstanceId.js";
import { attemptWorkspaceDir } from "../runstore/workspaceLayout.js";
import { createRunStore } from "../runstore/createStore.js";
import { globalStageflowHome } from "../project/globalHome.js";
import { loadRunContext } from "./resumeReconstruct.js";
import {
  bindPiAgentDirEnv,
  overlayStageBindingEnv,
  rootsForStageWorker,
  stageBindingEnvFromRun,
  withResolvedAuthPath,
} from "./stageRoots.js";
import { buildStageEnvironment } from "./stageEnvironment.js";
import { ensureStageCacheDirs } from "./stageCacheEnv.js";
import { PACKAGE_VERSION } from "../package-meta.js";
import { openStageSandbox } from "./stageSandbox.js";
import {
  runStage,
  type RunStageOutcome,
  isRunStageWaiting,
} from "./stageRunner.js";
import { openStageAttempt } from "./stageAttemptBootstrap.js";
import { attemptContext } from "./stageAttemptContext.js";
import { loadActiveFeedbackLoopContext } from "./feedbackLoopCoordinator.js";
import {
  buildCompletedEnvelopesFromRun,
  resolvePriorEnvelope,
} from "./envelopeRouting.js";
import { assignment } from "./cloneSchedule.js";
import { artifactGrantsFromPriors } from "./priorArtifactGrants.js";
import {
  outcomeToWorkerResult,
  SF_STAGE_WORKER,
  STAGE_WORKER_EXIT,
  type StageWorkerInput,
  type StageWorkerResult,
  SF_WORKER_HOST_OWNER,
} from "./stageWorkerProtocol.js";
import type { OwnerScope } from "../owner/ownerScope.js";

export type { StageWorkerInput, StageWorkerResult } from "./stageWorkerProtocol.js";

function stageWorkerIo<A>(run: () => Promise<A>): Effect.Effect<A, Error> {
  return Effect.tryPromise({
    try: run,
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });
}

function stageWorkerAttempt<A>(run: () => Promise<A>): Promise<A> {
  return runEffect(stageWorkerIo(run));
}

export async function runStageWorker(
  input: StageWorkerInput,
): Promise<RunStageOutcome> {
  const store = createRunStore({ rootDir: globalStageflowHome() });
  const { meta, task, loaded } = await runEffect(
    Effect.tryPromise({
      try: () => loadRunContext(store, input.owner, input.runId, input.rootDir),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    }),
  );
  // Everything the worker does is the run's work: deep readers that ask for the request owner get the run's.
  const work = () => runWithOwner(input.owner, () => runStageWorkerForRun(input, store, input.owner, meta, task, loaded));
  const hostOwnerId = process.env[SF_WORKER_HOST_OWNER];
  return hostOwnerId ? runInHost(ownerScope(hostOwnerId), work) : work();
}

async function runStageWorkerForRun(
  input: StageWorkerInput,
  store: ReturnType<typeof createRunStore>,
  owner: OwnerScope,
  meta: Awaited<ReturnType<typeof loadRunContext>>["meta"],
  task: Awaited<ReturnType<typeof loadRunContext>>["task"],
  loaded: Awaited<ReturnType<typeof loadRunContext>>["loaded"],
): Promise<RunStageOutcome> {
  const definitionId = definitionIdForInstance(meta.pipeline_dag, input.stageId);
  const stage = loaded.stages.find((s) => s.id === definitionId);
  if (!stage) {
    return {
      ok: false,
      reason: `Stage ${input.stageId} not in pipeline ${meta.pipeline_id}`,
    };
  }

  const dag = meta.pipeline_dag ?? loaded.dag;

  const manifestOutcome = await stageWorkerAttempt(() => loadStageflowManifestOutcome(input.rootDir));
  const agent = withStageBuiltinTools(
    resolveStagePort({
      global: manifestOutcome.ok
        ? asAgentBackendId(manifestOutcome.value.manifest.agent)
        : undefined,
      pipeline: asAgentBackendId(loaded.pipeline.agent),
      stage: asAgentBackendId(stage.agent),
    }),
    input.builtinTools,
  );
  const workspaceDir = store.getWorkspaceDir(input.runId);
  const checkoutRoot = meta.checkout_root;
  const binding =
    input.env !== undefined
      ? {
          env: input.env,
          kind: input.bindingKind ?? "unbound",
        }
      : stageBindingEnvFromRun({
          meta,
          task,
          runWorkspaceDir: workspaceDir,
          hostEnv: process.env,
        });
  const baseEnv: Record<string, string> =
    process.env[SF_STAGE_WORKER] === "1"
      ? Object.fromEntries(
          Object.entries(process.env).filter(
            (e): e is [string, string] => e[1] !== undefined,
          ),
        )
      : buildStageEnvironment({
          hostEnv: process.env,
          cacheVars: ensureStageCacheDirs(),
          packageVersion: PACKAGE_VERSION,
        }).env;
  const stageEnv: Record<string, string> = Object.fromEntries(
    Object.entries(overlayStageBindingEnv(baseEnv, binding.env, binding.kind))
      .filter((e): e is [string, string] => e[1] !== undefined),
  );
  const mode = input.mode ?? "run";
  const attempt = input.attempt ?? 1;
  const attemptDir = attemptWorkspaceDir(workspaceDir, input.stageId, attempt);
  loadNamedSecretsFromAttemptDir(attemptDir);
  const attemptCtx =
    input.attempt !== undefined ? attemptContext(input.attempt) : undefined;
  const eventOptions = { attempt };
  let roots = withResolvedAuthPath(
    rootsForStageWorker(
      workspaceDir,
      input.stageId,
      stage.model,
      checkoutRoot,
      attemptCtx,
    ),
    input.rootDir,
  );
  const unbindAgentDir = bindPiAgentDirEnv(roots.agentDir);

  const completedEnvelopes = await stageWorkerAttempt(() =>
    buildCompletedEnvelopesFromRun(store, owner, input.runId, undefined, dag),
  );
  const assigned = assignment(
    dag,
    input.stageId,
    definitionId,
    completedEnvelopes,
  );
  const priorResult =
    assigned ??
    (await stageWorkerAttempt(() =>
      resolvePriorEnvelope({
        dag,
        stageId: input.stageId,
        completedEnvelopes,
        store,
        owner,
        runId: input.runId,
      }),
    ));
  const artifactGrants = priorResult.ok
    ? await stageWorkerAttempt(() => artifactGrantsFromPriors(workspaceDir, priorResult))
    : [];

  const sandbox = await stageWorkerAttempt(() =>
    openStageSandbox({
    env: process.env,
    roots,
    runId: input.runId,
    stageId: input.stageId,
    attempt,
    attemptDir,
    ...(checkoutRoot !== undefined ? { checkoutRoot } : {}),
    ...(artifactGrants.length > 0 ? { grants: artifactGrants } : {}),
  }),
  );
  roots = sandbox.roots;
  if (artifactGrants.length > 0) {
    roots = { ...roots, artifactGrants };
  }
  const beforeVerify = sandbox.beforeVerify;
  let outcome: RunStageOutcome | undefined;
  let thrown: unknown;

  try {
    outcome = await (async (): Promise<RunStageOutcome> => {
    if (sandbox.failure !== undefined) {
      return { ok: false, reason: sandbox.failure };
    }

    if (mode === "resume") {
      const opened = await stageWorkerAttempt(() =>
        openStageAttempt({
        owner,
        agent,
        store,
        runId: input.runId,
        stage,
        stageId: input.stageId,
        task,
        dag,
        checkoutRoot,
        workspaceDir,
        factoryCwd: input.rootDir,
        attemptCtx,
        operatorCatalog: input.operatorCatalog,
        roots,
        resumeToken: input.sessionFilePath,
        sessionMode: "waiting_resume",
        stageEnv,
        onActivity: (event) => {
          void store.appendStageEvent(
            owner,
            input.runId,
            input.stageId,
            event,
            eventOptions,
          );
        },
      }),
      );
      if (!opened.ok) {
        return { ok: false, reason: opened.reason };
      }
      opened.handle.deliverAnswer(input.resumeAnswer);
      const outcome = await stageWorkerAttempt(() =>
        runStage({
        owner,
        agent,
        store,
        runId: input.runId,
        stage,
        stageId: input.stageId,
        task,
        dag,
        checkoutRoot,
        workspaceDir,
        skipStarted: true,
        existingHandle: opened.handle,
        workerMode: true,
        roots,
        attemptCtx,
        factoryCwd: input.rootDir,
        operatorCatalog: input.operatorCatalog,
        skipGates: input.skipGates,
        stageEnv,
        beforeVerify,
      }),
      );
      return outcome;
    }

    if (mode === "timeout_resume") {
      if (input.sessionFilePath === undefined) {
        return {
          ok: false,
          reason: "timeout_resume requires --session-file",
        };
      }
      const opened = await stageWorkerAttempt(() =>
        openStageAttempt({
        owner,
        agent,
        store,
        runId: input.runId,
        stage,
        stageId: input.stageId,
        task,
        dag,
        checkoutRoot,
        workspaceDir,
        factoryCwd: input.rootDir,
        attemptCtx,
        operatorCatalog: input.operatorCatalog,
        roots,
        resumeToken: input.sessionFilePath,
        sessionMode: "timeout_resume",
        stageEnv,
        onActivity: (event) => {
          void store.appendStageEvent(
            owner,
            input.runId,
            input.stageId,
            event,
            eventOptions,
          );
        },
      }),
      );
      if (!opened.ok) {
        return { ok: false, reason: opened.reason };
      }
      return stageWorkerAttempt(() =>
        runStage({
        owner,
        agent,
        store,
        runId: input.runId,
        stage,
        stageId: input.stageId,
        task,
        dag,
        checkoutRoot,
        workspaceDir,
        skipStarted: true,
        existingHandle: opened.handle,
        workerMode: true,
        roots,
        attemptCtx,
        factoryCwd: input.rootDir,
        operatorCatalog: input.operatorCatalog,
        skipGates: input.skipGates,
        sessionMode: "timeout_resume",
        resumeToken: input.sessionFilePath,
        stageEnv,
        beforeVerify,
      }),
      );
    }

    if (mode === "feedback_resume" || mode === "new_session") {
      const feedbackLoopContext = await stageWorkerAttempt(() =>
        loadActiveFeedbackLoopContext(store, owner, input.runId, input.stageId),
      );
      if (mode === "feedback_resume" && feedbackLoopContext === undefined) {
        return {
          ok: false,
          reason: "feedback_resume requires an active feedback-loop context",
        };
      }
      const priorAttempt = feedbackLoopContext?.prior_stage_attempt;
      const resumeToken =
        input.sessionFilePath ??
        (mode === "feedback_resume" && priorAttempt !== undefined
          ? attemptContext(priorAttempt).sessionPath(workspaceDir, input.stageId)
          : undefined);
      const opened = await stageWorkerAttempt(() =>
        openStageAttempt({
        owner,
        agent,
        store,
        runId: input.runId,
        stage,
        stageId: input.stageId,
        task,
        dag,
        checkoutRoot,
        workspaceDir,
        factoryCwd: input.rootDir,
        attemptCtx,
        operatorCatalog: input.operatorCatalog,
        roots,
        ...(resumeToken !== undefined ? { resumeToken } : {}),
        sessionMode: mode,
        ...(feedbackLoopContext !== undefined ? { feedbackLoopContext } : {}),
        stageEnv,
        onActivity: (event) => {
          void store.appendStageEvent(
            owner,
            input.runId,
            input.stageId,
            event,
            eventOptions,
          );
        },
      }),
      );
      if (!opened.ok) {
        return { ok: false, reason: opened.reason };
      }
      return stageWorkerAttempt(() =>
        runStage({
        owner,
        agent,
        store,
        runId: input.runId,
        stage,
        stageId: input.stageId,
        task,
        dag,
        checkoutRoot,
        workspaceDir,
        existingHandle: opened.handle,
        workerMode: true,
        roots,
        attemptCtx,
        factoryCwd: input.rootDir,
        operatorCatalog: input.operatorCatalog,
        skipGates: input.skipGates,
        stageEnv,
        beforeVerify,
      }),
      );
    }

    return stageWorkerAttempt(() =>
      runStage({
      owner,
      agent,
      store,
      runId: input.runId,
      stage,
      stageId: input.stageId,
      task,
      dag,
      checkoutRoot,
      workspaceDir,
      workerMode: true,
      roots,
      attemptCtx,
      factoryCwd: input.rootDir,
      operatorCatalog: input.operatorCatalog,
      skipGates: input.skipGates,
      stageEnv,
      beforeVerify,
    }),
    );
    })();
  } catch (err) {
    thrown = err;
  } finally {
    unbindAgentDir();
    await stageWorkerAttempt(() => sandbox.close());
  }

  if (thrown !== undefined) throw thrown;
  if (outcome === undefined) {
    throw new Error("stage worker finished without an outcome");
  }
  return outcome;
}

export function sendWorkerResult(result: StageWorkerResult): Promise<void> {
  if (typeof process.send !== "function") {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    try {
      const ok = process.send!(result, (err) => {
        void err;
        resolve();
      });
      if (ok === false) {
        resolve();
      }
    } catch {
      resolve();
    }
  });
}

export function exitCodeForOutcome(outcome: RunStageOutcome): number {
  if (isRunStageWaiting(outcome)) {
    return STAGE_WORKER_EXIT.WAITING;
  }
  if (outcome.ok) {
    return STAGE_WORKER_EXIT.SUCCEEDED;
  }
  return STAGE_WORKER_EXIT.FAILED;
}

export async function exitForOutcome(outcome: RunStageOutcome): Promise<number> {
  const message = outcomeToWorkerResult(outcome);
  await stageWorkerAttempt(() => sendWorkerResult(message));
  return exitCodeForOutcome(outcome);
}
