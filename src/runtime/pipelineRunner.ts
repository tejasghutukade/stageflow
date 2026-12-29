import { pinInlinePipelineRevision, pinPipelineRevision, type StoredPipelineRevision } from "./pinCatalogRevision.js";
import type { MemoryStorePort } from "../memory/store.js";
import { readPinnedRevision } from "./runRevision.js";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { Cause, Effect, Exit } from "effect";
import { runEffect } from "../effect/runEffect.js";
import { RunStoreService, runStoreFromInstance } from "../runstore/runStoreEffect.js";
import type { RunSubmission } from "../runstore/submission.js";
import type { StagePort } from "../agent/port.js";
import {
  buildValidationResult,
  loadPipelineValidated,
  type ValidationFinding,
} from "../config/validateCatalog.js";
import { loadTaskFromYaml } from "../config/loadTask.js";
import { ownerScope, type OwnerScope } from "../owner/ownerScope.js";
import type { RunDetail, RunOrigin, RunStore } from "../runstore/port.js";
import {
  resolveAndValidateCheckout,
  resolveEffectiveGitIdentity,
  stageBindingEnvFromRun,
} from "./stageRoots.js";
import type { StageEnvelope } from "../types/envelope.js";
import type { StageHitlController } from "../hitl/controller.js";
import type { InlinePipelineDefinition, LoadedPipeline } from "../types/pipeline.js";
import type { TaskFile } from "../types/task.js";
import { buildPipelineDagSnapshotFromLoaded } from "../runstore/pipelineDagSnapshot.js";
import { normalizeCatalogPath } from "../runstore/normalizeCatalogPath.js";
import { runPipelineDag } from "./pipelineScheduler.js";
import {
  readMaxActiveStagesPerRun,
  readStageExecutionMode,
  type StageExecutionMode,
} from "./stageConcurrency.js";
import type { StageBrowserSupport } from "../browser/browserHost.js";
import type { ArtifactHostServices } from "../artifacts/bindingQuery.js";
import type { ChannelHost } from "../channels/host.js";
import { StageProcessLauncher } from "./stageProcessLauncher.js";
import { beginEngineShadow, engineShadowEnabled, observeRunStore } from "./engineShadow.js";
import { resolveRunEngine } from "./engineChoice.js";
import { NextEngineHost, type NextEngineRunContext } from "./nextEngineHost.js";
import type { FunctionRouteInvoker } from "./functionRoute.js";
import type { RunMeta } from "../runstore/port.js";
import { PipelineValidationError } from "./pipelineValidationError.js";
import type { OperatorCatalog } from "./stageAttemptBootstrap.js";
import { checkTaskEntryInput } from "./taskInput.js";
import { pipelinePersistenceForStart } from "./startPayload.js";
import {
  materializeRunSkills,
  type SkillsPayload,
} from "./runSkills.js";
import {
  preflightFailureCode,
  runPipelinePreflight,
} from "../preflight/pipelinePreflight.js";
import { channelFailureSummary } from "../preflight/channelChecks.js";
import { missingToolSummary } from "../preflight/toolHints.js";
import { networkError } from "../errors/codes.js";
import { newRunId } from "../runstore/paths.js";
import {
  bindingFromFields,
  buildInitialRunManifest,
  collectDeclaredSecretValues,
  finaliseStoredRunManifest,
} from "../runstore/runManifest.js";
import {
  getRequestAuth,
} from "../server/requestAuthContext.js";
import { registerNamedSecrets } from "../logging/namedSecrets.js";
import { shouldRegisterValue } from "../logging/redact.js";
import { defineErrorTag } from "../effect/errorTag.js";

export { PipelineValidationError } from "./pipelineValidationError.js";

export class PipelinePreflightError extends Error {
  declare readonly _tag: "PipelinePreflightError";
  readonly code: string;
  readonly preflight: Awaited<ReturnType<typeof runPipelinePreflight>>;

  constructor(
    code: string,
    preflight: Awaited<ReturnType<typeof runPipelinePreflight>>,
  ) {
    const detail =
      code === "channel_check_failed"
        ? channelFailureSummary(preflight.checks)
        : code === "missing_tool"
          ? missingToolSummary(preflight.checks)
          : undefined;
    super(`Pipeline preflight failed: ${code}${detail ? `: ${detail}` : ""}`);
    this.name = "PipelinePreflightError";
    this.code = code;
    this.preflight = preflight;
  }

  toNetworkBody() {
    return networkError(this.code, this.message, {
      checks: this.preflight.checks,
    });
  }
}

defineErrorTag(PipelinePreflightError, "PipelinePreflightError");

export type PipelineRunOutcome = "succeeded" | "failed" | "waiting" | "cancelled";

export class InlinePipelineTooLargeError extends Error {
  declare readonly _tag: "InlinePipelineTooLargeError";
  readonly code = "inline_pipeline_too_large" as const;
  readonly bytes: number;
  readonly maxBytes: number;

  constructor(bytes: number, maxBytes: number) {
    super(
      `Inline pipeline body is ${bytes} bytes; max is ${maxBytes} (inline_pipeline_too_large)`,
    );
    this.name = "InlinePipelineTooLargeError";
    this.bytes = bytes;
    this.maxBytes = maxBytes;
  }
}

defineErrorTag(InlinePipelineTooLargeError, "InlinePipelineTooLargeError");

/** Thrown when queued→running CAS fails (e.g. cancel won the race). */
export class QueuedRunActivationAborted extends Error {
  declare readonly _tag: "QueuedRunActivationAborted";
  readonly runId: string;
  readonly currentStatus?: string;

  constructor(runId: string, currentStatus?: string) {
    super(
      currentStatus === undefined
        ? `Queued run ${runId} could not be activated`
        : `Queued run ${runId} could not be activated (status=${currentStatus})`,
    );
    this.name = "QueuedRunActivationAborted";
    this.runId = runId;
    this.currentStatus = currentStatus;
  }
}

defineErrorTag(QueuedRunActivationAborted, "QueuedRunActivationAborted");

export type PipelineRunResult = {
  ok: boolean;
  outcome: PipelineRunOutcome;
  runDir: string;
  runId: string;
  reason?: string;
  findings?: ValidationFinding[];
  /** Stage parked on operator input, when the run is waiting. */
  waitingStageId?: string;
  /** The parked question, when the prompt has one. Human output only. */
  waitingSummary?: string;
  waitingKind?: RunDetail["waiting_kind"];
  feedbackLoopId?: string;
  /** Stage that failed, when the run failed on a stage. */
  failedStageId?: string;
  /** Sum of stage cost, when any stage reported usage. */
  totalCostUsd?: number;
};

export type StartedPipeline = {
  created?: boolean;
  runId: string;
  runDir: string;
  done: Promise<PipelineRunResult>;
};

export type PreparedPipeline = {
  task: TaskFile;
  loaded: LoadedPipeline;
  run: { runId: string; workspaceDir: string; owner: OwnerScope; created?: boolean };
  agent: StagePort;
  store: RunStore;
  cwd: string;
  projectRoot: string;
  checkoutRoot?: string;
  hitl?: StageHitlController;
  executionMode?: StageExecutionMode;
  stageProcessLauncher?: StageProcessLauncher;
  browser?: StageBrowserSupport;
  artifacts?: ArtifactHostServices;
  /** Host memories. Default: the folders under `$STAGEFLOW_HOME`. */
  memories?: MemoryStorePort;
  channelHost?: ChannelHost;
  operatorCatalog?: OperatorCatalog;
  skipGates?: boolean;
  entryOwner?: import("../owner/ownerScope.js").OwnerScope;
  findings?: ValidationFinding[];
};

function resolveStageProcessLauncher(
  executionMode: StageExecutionMode,
  override?: StageProcessLauncher,
): StageProcessLauncher | undefined {
  if (executionMode === "inprocess") {
    return override;
  }
  if (override !== undefined) {
    return override;
  }
  return new StageProcessLauncher();
}

export function startPreflightEffect(loaded: LoadedPipeline, projectRoot: string, owner: OwnerScope) {
  return Effect.gen(function* () {
    const result = yield* Effect.tryPromise({
      try: () =>
        runPipelinePreflight(loaded, {
          projectRoot,
          forStart: true,
          owner,
        }),
      catch: (cause) =>
        cause instanceof Error ? cause : new Error(String(cause)),
    });
    if (!result.ok) {
      const code =
        preflightFailureCode(result, { forStart: true }) ?? "missing_tool";
      return yield* Effect.fail(new PipelinePreflightError(code, result));
    }
    return result;
  });
}

export function runStartPreflight(loaded: LoadedPipeline, projectRoot: string, owner: OwnerScope) {
  return Effect.runPromiseExit(startPreflightEffect(loaded, projectRoot, owner));
}

function errorFromPreflightExit(squashed: unknown): Error {
  if (squashed instanceof Error) {
    return squashed;
  }
  if (typeof squashed === "string") {
    return new Error(squashed);
  }
  return new Error("Effect failed");
}

async function preparePipeline(options: {
  dispatchKey?: string;
  submission?: RunSubmission;
  agent: StagePort;
  store: RunStore;
  taskPath?: string;
  taskYaml?: string;
  pipeline: string | InlinePipelineDefinition;
  cwd: string;
  projectRoot?: string;
  checkoutOverride?: string;
  /** Preallocated run id + binding fields from Host materialize (KTD1). */
  runId?: string;
  /**
   * When true with `runId`, activate an existing `queued` row instead of createRun
   * (admission-queue dequeue path — KTD2).
   */
  reuseExistingRun?: boolean;
  checkoutRoot?: string;
  repository?: string;
  ref?: string;
  resolvedSha?: string;
  runBranch?: string;
  gitSha?: string;
  ciPrUrl?: string;
  ciJobUrl?: string;
  hitl?: StageHitlController;
  executionMode?: StageExecutionMode;
  stageProcessLauncher?: StageProcessLauncher;
  browser?: StageBrowserSupport;
  artifacts?: ArtifactHostServices;
  /** Host memories. Default: the folders under `$STAGEFLOW_HOME`. */
  memories?: MemoryStorePort;
  channelHost?: ChannelHost;
  operatorCatalog?: OperatorCatalog;
  skipGates?: boolean;
  callerId?: string | null;
  origin?: RunOrigin;
  skills?: SkillsPayload;
  owner: OwnerScope;
  engine?: "current" | "next";
  /** Run this stored revision instead of loading and pinning the pipeline files. */
  revision?: StoredPipelineRevision;
}): Promise<PreparedPipeline> {
  // A queued run was validated and pinned when it was enqueued; activating it
  // must run that revision, not whatever the files say now.
  const { owner } = options;
  const pinnedForQueuedRun =
    options.reuseExistingRun === true && options.runId !== undefined
      ? await readPinnedRevision(
          options.store,
          await runEffect(
            Effect.gen(function* () {
              const store = yield* RunStoreService;
              return yield* store.readRunMeta(owner, options.runId!);
            }).pipe(Effect.provide(runStoreFromInstance(options.store))),
          ),
        )
      : undefined;
  let loaded: LoadedPipeline;
  let validationFindings: ValidationFinding[] = [];
  if (pinnedForQueuedRun) {
    loaded = pinnedForQueuedRun.revision.compiled.loaded;
  } else if (options.revision) {
    loaded = options.revision.loaded;
  } else {
    const loadResult = await loadPipelineValidated(options.pipeline, {
      cwd: options.cwd,
      projectRoot: options.projectRoot ?? options.cwd,
      validateStages: true,
      owner: options.owner,
      ...(options.memories !== undefined ? { memories: options.memories } : {}),
    });
    if (!loadResult.ok) {
      throw new PipelineValidationError(
        buildValidationResult("pipeline", loadResult.findings, false),
      );
    }
    loaded = loadResult.loaded;
    validationFindings = loadResult.findings;
  }

  const preflightExit = await runStartPreflight(
    loaded,
    options.projectRoot ?? options.cwd,
    options.owner,
  );
  if (Exit.isFailure(preflightExit)) {
    throw errorFromPreflightExit(Cause.squash(preflightExit.cause));
  }
  const preflight = preflightExit.value;

  const taskYaml =
    options.taskYaml ??
    (options.taskPath
      ? await readFile(options.taskPath, "utf8")
      : (() => {
          throw new Error("taskPath or taskYaml is required");
        })());
  const label = options.taskPath ?? "task.yaml";
  const task = loadTaskFromYaml(taskYaml, `task file ${label}`);
  const pairing = checkTaskEntryInput(task, loaded, {
    cwd: options.cwd,
    taskPath: options.taskPath,
    checkoutOverride: options.checkoutOverride,
  });
  if (pairing.some((finding) => finding.severity === "error")) {
    throw new PipelineValidationError(
      buildValidationResult("pipeline", pairing, false),
    );
  }
  const warningFindings = [
    ...validationFindings.filter((finding) => finding.severity === "warning"),
    ...pairing.filter((finding) => finding.severity === "warning"),
  ];
  for (const finding of warningFindings) {
    console.error(`${finding.code}: ${finding.message}`);
  }

  // Materialization is owned by RunManager (KTD1). When checkoutRoot is supplied,
  // do not re-resolve or fetch here.
  const checkoutRoot =
    options.checkoutRoot !== undefined
      ? options.checkoutRoot
      : await resolveAndValidateCheckout(
          task,
          options.checkoutOverride,
          options.cwd,
        );

  // A stored revision's loaded pipeline carries its catalog entry, not the file's path.
  const pipelinePath =
    typeof options.pipeline === "string"
      ? normalizeCatalogPath(
          options.revision ? path.resolve(options.cwd, options.pipeline) : loaded.pipelinePath,
        )
      : undefined;
  const persistence = pipelinePersistenceForStart(options.pipeline);
  if (!persistence.ok) {
    throw new InlinePipelineTooLargeError(
      persistence.bytes,
      persistence.maxBytes,
    );
  }
  const taskPath = options.taskPath
    ? normalizeCatalogPath(path.resolve(options.cwd, options.taskPath))
    : undefined;
  const projectRoot = normalizeCatalogPath(
    options.projectRoot ?? options.cwd,
  );

  const gitIdentity = resolveEffectiveGitIdentity(
    process.env,
    task.git_identity,
  );

  let run: PreparedPipeline["run"];
  if (options.reuseExistingRun === true) {
    const runId = options.runId;
    if (runId === undefined || runId.trim() === "") {
      throw new Error("reuseExistingRun requires a preallocated runId");
    }
    await options.store.patchRunWorkspaceBinding(owner, runId, {
      ...(checkoutRoot !== undefined ? { checkoutRoot } : {}),
      ...(options.repository !== undefined
        ? { repository: options.repository }
        : {}),
      ...(options.ref !== undefined ? { ref: options.ref } : {}),
      ...(options.resolvedSha !== undefined
        ? { resolvedSha: options.resolvedSha }
        : {}),
      ...(options.runBranch !== undefined
        ? { runBranch: options.runBranch }
        : {}),
    });
    const activated = await runEffect(
      Effect.gen(function* () {
        const store = yield* RunStoreService;
        return yield* store.tryUpdateRunStatus(owner, runId, "running", "queued");
      }).pipe(Effect.provide(runStoreFromInstance(options.store))),
    );
    if (!activated) {
      let currentStatus: string | undefined;
      try {
        currentStatus = (
          await runEffect(
            Effect.gen(function* () {
              const store = yield* RunStoreService;
              return yield* store.readRunMeta(owner, runId);
            }).pipe(Effect.provide(runStoreFromInstance(options.store))),
          )
        ).status;
      } catch {
        currentStatus = undefined;
      }
      throw new QueuedRunActivationAborted(runId, currentStatus);
    }
    run = { runId, workspaceDir: options.store.getWorkspaceDir(runId), owner };
  } else {
    const runId = options.runId ?? newRunId();
    const createdAt = new Date().toISOString();
    const auth = getRequestAuth();
    const surface = auth?.surface ?? "cli";
    const callerId =
      options.callerId !== undefined && options.callerId !== null
        ? options.callerId
        : null;
    const secretNames = loaded.stages.flatMap((s) =>
      (s.secrets ?? []).map((d) => d.name),
    );
    const namedSecrets = collectDeclaredSecretValues(secretNames).filter((s) =>
      shouldRegisterValue(s.value),
    );
    if (namedSecrets.length > 0) {
      registerNamedSecrets(namedSecrets);
    }
    const runManifest = buildInitialRunManifest({
      runId,
      createdAt,
      callerId,
      surface,
      binding: bindingFromFields({
        repository: options.repository,
        ref: options.ref,
        resolvedSha: options.resolvedSha,
        runBranch: options.runBranch,
        checkoutRoot,
      }),
      pipelineSource: persistence.fields.pipelineSource,
      pipelinePath,
      pipelineBody: persistence.fields.pipelineBody ?? null,
      taskYaml,
      taskPath,
      skills: options.skills,
      stages: loaded.stages,
      toolchain: preflight.toolchain.checks,
      namedSecrets,
    });
    const inlinePipeline = typeof options.pipeline === "string" ? undefined : options.pipeline;
    const pinned =
      options.revision !== undefined
        ? { hash: options.revision.hash, dag: options.revision.dag }
        : pipelinePath !== undefined
        ? await runEffect(
            Effect.tryPromise({
              try: () =>
                pinPipelineRevision({
                  store: options.store,
                  owner: options.owner,
                  projectRoot,
                  pipelineFile: pipelinePath,
                }),
              catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
            }),
          )
        : inlinePipeline !== undefined
        ? await runEffect(
            Effect.tryPromise({
              try: () =>
                pinInlinePipelineRevision({
                  store: options.store,
                  owner: options.owner,
                  projectRoot,
                  pipeline: inlinePipeline,
                }),
              catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
            }),
          )
        : undefined;
    run = await runEffect(
      Effect.gen(function* () {
        const store = yield* RunStoreService;
        return yield* store.createRun({
          dispatchKey: options.dispatchKey,
          submission: options.submission,
          runId,
          pipelineId: loaded.pipeline.id,
          taskYaml,
          taskId: task.id,
          checkoutRoot,
          gitSha: options.gitSha,
          ciPrUrl: options.ciPrUrl,
          ciJobUrl: options.ciJobUrl,
          pipelineDag: pinned?.dag ?? buildPipelineDagSnapshotFromLoaded(loaded),
          catalogRevision: pinned?.hash ?? null,
          engine:
            options.engine ??
            resolveRunEngine({
              dag: pinned?.dag ?? buildPipelineDagSnapshotFromLoaded(loaded),
            }),
          pipelinePath,
          taskPath,
          projectRoot,
          repository: options.repository,
          ref: options.ref,
          resolvedSha: options.resolvedSha,
          runBranch: options.runBranch,
          gitAuthorName: gitIdentity.name,
          gitAuthorEmail: gitIdentity.email,
          pipelineSource: persistence.fields.pipelineSource,
          ...(persistence.fields.pipelineBody !== undefined
            ? { pipelineBody: persistence.fields.pipelineBody }
            : {}),
          ...(callerId !== null ? { callerId } : {}),
          ...(options.origin !== undefined ? { origin: options.origin } : {}),
          runManifest,
          skipGates: options.skipGates,
          owner: options.owner,
        });
      }).pipe(Effect.provide(runStoreFromInstance(options.store))),
    ).then((created) => ({ ...created, owner }));
  }
  if (options.skills !== undefined && Object.keys(options.skills).length > 0) {
    await materializeRunSkills(run.workspaceDir, options.skills);
  }
  const executionMode = readStageExecutionMode(
    process.env,
    options.executionMode,
  );
  const stageProcessLauncher = resolveStageProcessLauncher(
    executionMode,
    options.stageProcessLauncher,
  );
  return {
    task,
    loaded,
    run,
    agent: options.agent,
    store: options.store,
    cwd: options.cwd,
    projectRoot: options.projectRoot ?? options.cwd,
    checkoutRoot,
    hitl: options.hitl,
    executionMode,
    stageProcessLauncher,
    browser: options.browser,
    ...(options.artifacts ? { artifacts: options.artifacts } : {}),
    ...(options.memories !== undefined ? { memories: options.memories } : {}),
    ...(options.channelHost ? { channelHost: options.channelHost } : {}),
    operatorCatalog: options.operatorCatalog,
    skipGates: options.skipGates,
    entryOwner: options.owner,
    ...(warningFindings.length > 0 ? { findings: warningFindings } : {}),
  };
}

export type ExecuteStagesOptions = {
  maxActiveStagesPerRun?: number;
  resumeFromStageId?: string;
  initialPrior?: StageEnvelope | null;
  /** @deprecated Linear pipelines only — use resumeFromStageId for DAG resume. */
  startAtStageIndex?: number;
  executionMode?: StageExecutionMode;
  stageProcessLauncher?: StageProcessLauncher;
  schedulingHalt?: { halted: boolean };
  functionRouteInvoker?: FunctionRouteInvoker;
  nextEngine?: NextEngineHost;
};

async function drivePreparedNextEngine(
  prepared: PreparedPipeline,
  dag: NonNullable<RunMeta["pipeline_dag"]>,
  meta: RunMeta,
  options: ExecuteStagesOptions | undefined,
): Promise<PipelineRunResult> {
  const executionMode = options?.executionMode ?? prepared.executionMode ?? readStageExecutionMode(process.env);
  const binding = stageBindingEnvFromRun({
    meta,
    task: prepared.task,
    runWorkspaceDir: prepared.run.workspaceDir,
    hostEnv: process.env,
  });
  const ctx: NextEngineRunContext = {
    owner: ownerScope(meta.ownerScope),
    runId: prepared.run.runId,
    workspaceDir: prepared.run.workspaceDir,
    pipelineId: prepared.loaded.pipeline.id,
    revision: meta.catalog_revision ?? null,
    originalDag: dag,
    loaded: prepared.loaded,
    task: prepared.task,
    agent: prepared.agent,
    store: prepared.store,
    maxActiveStages: options?.maxActiveStagesPerRun ?? readMaxActiveStagesPerRun(process.env),
    skipGates: prepared.skipGates,
    executionMode,
    factoryCwd: prepared.projectRoot,
    checkoutRoot: prepared.checkoutRoot,
    hitl: prepared.hitl,
    operatorCatalog: prepared.operatorCatalog,
    browser: prepared.browser,
    artifacts: prepared.artifacts,
    memories: prepared.memories,
    channelHost: prepared.channelHost,
    stageProcessLauncher: options?.stageProcessLauncher ?? prepared.stageProcessLauncher,
    functionRouteInvoker: options?.functionRouteInvoker,
    stageBinding: binding,
  };
  const host = options?.nextEngine ?? new NextEngineHost(async (owner, runId) => (runId === ctx.runId && owner.id === ctx.owner.id ? ctx : undefined));
  return host.run(ctx);
}

export async function executeStages(
  prepared: PreparedPipeline,
  options?: ExecuteStagesOptions,
): Promise<PipelineRunResult> {
  const { owner } = prepared.run;
  const runMeta = await prepared.store.readRunMeta(owner, prepared.run.runId);
  if (runMeta.engine === "next" && runMeta.pipeline_dag !== undefined) {
    return drivePreparedNextEngine(prepared, runMeta.pipeline_dag, runMeta, options);
  }
  const maxActiveStagesPerRun = readMaxActiveStagesPerRun(
    process.env,
    options?.maxActiveStagesPerRun,
  );
  const executionMode =
    options?.executionMode ??
    prepared.executionMode ??
    readStageExecutionMode(process.env);
  const stageProcessLauncher = resolveStageProcessLauncher(
    executionMode,
    options?.stageProcessLauncher ?? prepared.stageProcessLauncher,
  );
  const shadow = beginEngineShadow({
    store: prepared.store,
    owner: prepared.run.owner,
    runId: prepared.run.runId,
    workspaceDir: prepared.run.workspaceDir,
    maxActiveStages: maxActiveStagesPerRun,
    skipGates: prepared.skipGates === true,
  });
  let result: PipelineRunResult;
  try {
    result = await runPipelineDag({
      prepared,
      maxActiveStagesPerRun,
      resumeFromStageId: options?.resumeFromStageId,
      initialPrior: options?.initialPrior,
      startAtStageIndex: options?.startAtStageIndex,
      executionMode,
      stageProcessLauncher,
      schedulingHalt: options?.schedulingHalt,
    });
  } catch (error) {
    shadow.currentFinished(error instanceof Error ? error.message : String(error));
    throw error;
  }
  if (result.outcome !== "waiting") shadow.currentFinished(result.reason);
  if (prepared.findings !== undefined && prepared.findings.length > 0) {
    return { ...result, findings: prepared.findings };
  }
  return result;
}

export async function runPipeline(options: {
  agent: StagePort;
  store: RunStore;
  taskPath?: string;
  taskYaml?: string;
  pipeline: string | InlinePipelineDefinition;
  cwd?: string;
  projectRoot?: string;
  checkoutOverride?: string;
  hitl?: StageHitlController;
  maxActiveStagesPerRun?: number;
  executionMode?: StageExecutionMode;
  stageProcessLauncher?: StageProcessLauncher;
  browser?: StageBrowserSupport;
  artifacts?: ArtifactHostServices;
  /** Host memories. Default: the folders under `$STAGEFLOW_HOME`. */
  memories?: MemoryStorePort;
  channelHost?: ChannelHost;
  operatorCatalog?: OperatorCatalog;
  skipGates?: boolean;
  functionRouteInvoker?: FunctionRouteInvoker;
  nextEngine?: NextEngineHost;
  engine?: "current" | "next";
  owner: OwnerScope;
}): Promise<PipelineRunResult> {
  const cwd = options.cwd ?? process.cwd();
  const projectRoot = options.projectRoot ?? cwd;
  const store = engineShadowEnabled() ? observeRunStore(options.store) : options.store;
  const prepared = await preparePipeline({
    agent: options.agent,
    store,
    taskPath: options.taskPath,
    taskYaml: options.taskYaml,
    pipeline: options.pipeline,
    cwd,
    projectRoot,
    checkoutOverride: options.checkoutOverride,
    hitl: options.hitl,
    executionMode: options.executionMode,
    stageProcessLauncher: options.stageProcessLauncher,
    browser: options.browser,
    ...(options.artifacts ? { artifacts: options.artifacts } : {}),
    ...(options.memories !== undefined ? { memories: options.memories } : {}),
    ...(options.channelHost ? { channelHost: options.channelHost } : {}),
    operatorCatalog: options.operatorCatalog,
    skipGates: options.skipGates,
    owner: options.owner,
    ...(options.engine !== undefined ? { engine: options.engine } : {}),
  });
  return executeStages(prepared, {
    maxActiveStagesPerRun: options.maxActiveStagesPerRun,
    executionMode: prepared.executionMode,
    stageProcessLauncher: prepared.stageProcessLauncher,
    functionRouteInvoker: options.functionRouteInvoker,
    nextEngine: options.nextEngine,
  });
}

/** Create the run immediately, then execute stages in the returned promise. */
export async function startPipeline(options: {
  dispatchKey?: string;
  submission?: RunSubmission;
  agent: StagePort;
  store: RunStore;
  taskPath?: string;
  taskYaml?: string;
  pipeline: string | InlinePipelineDefinition;
  cwd?: string;
  projectRoot?: string;
  checkoutOverride?: string;
  runId?: string;
  checkoutRoot?: string;
  repository?: string;
  ref?: string;
  resolvedSha?: string;
  runBranch?: string;
  gitSha?: string;
  ciPrUrl?: string;
  ciJobUrl?: string;
  reuseExistingRun?: boolean;
  hitl?: StageHitlController;
  maxActiveStagesPerRun?: number;
  executionMode?: StageExecutionMode;
  stageProcessLauncher?: StageProcessLauncher;
  browser?: StageBrowserSupport;
  artifacts?: ArtifactHostServices;
  /** Host memories. Default: the folders under `$STAGEFLOW_HOME`. */
  memories?: MemoryStorePort;
  channelHost?: ChannelHost;
  operatorCatalog?: OperatorCatalog;
  skipGates?: boolean;
  schedulingHalt?: { halted: boolean };
  functionRouteInvoker?: FunctionRouteInvoker;
  nextEngine?: NextEngineHost;
  engine?: "current" | "next";
  callerId?: string | null;
  origin?: RunOrigin;
  skills?: SkillsPayload;
  owner: OwnerScope;
  revision?: StoredPipelineRevision;
}): Promise<StartedPipeline> {
  const { owner } = options;
  const cwd = options.cwd ?? process.cwd();
  const projectRoot = options.projectRoot ?? cwd;
  const store = engineShadowEnabled() ? observeRunStore(options.store) : options.store;
  const prepared = await preparePipeline({
    dispatchKey: options.dispatchKey,
    submission: options.submission,
    agent: options.agent,
    store,
    taskPath: options.taskPath,
    taskYaml: options.taskYaml,
    pipeline: options.pipeline,
    cwd,
    projectRoot,
    checkoutOverride: options.checkoutOverride,
    runId: options.runId,
    reuseExistingRun: options.reuseExistingRun,
    checkoutRoot: options.checkoutRoot,
    repository: options.repository,
    ref: options.ref,
    resolvedSha: options.resolvedSha,
    runBranch: options.runBranch,
    gitSha: options.gitSha,
    ciPrUrl: options.ciPrUrl,
    ciJobUrl: options.ciJobUrl,
    hitl: options.hitl,
    executionMode: options.executionMode,
    stageProcessLauncher: options.stageProcessLauncher,
    browser: options.browser,
    ...(options.artifacts ? { artifacts: options.artifacts } : {}),
    ...(options.memories !== undefined ? { memories: options.memories } : {}),
    ...(options.channelHost ? { channelHost: options.channelHost } : {}),
    operatorCatalog: options.operatorCatalog,
    skipGates: options.skipGates,
    callerId: options.callerId,
    ...(options.origin !== undefined ? { origin: options.origin } : {}),
    ...(options.skills !== undefined ? { skills: options.skills } : {}),
    owner: options.owner,
    ...(options.engine !== undefined ? { engine: options.engine } : {}),
    ...(options.revision !== undefined ? { revision: options.revision } : {}),
  });
  if (prepared.run.created === false) {
    const meta = await prepared.store.readRunMeta(owner, prepared.run.runId);
    return {
      created: false,
      runId: prepared.run.runId,
      runDir: prepared.run.workspaceDir,
      done: Promise.resolve({ ok: meta.status === "succeeded", outcome: meta.status === "succeeded" ? "succeeded" : "failed", runId: prepared.run.runId, runDir: prepared.run.workspaceDir, reason: "Recovered existing dispatch; execution was not restarted" }),
    };
  }
  const done = executeStages(prepared, {
    maxActiveStagesPerRun: options.maxActiveStagesPerRun,
    executionMode: prepared.executionMode,
    stageProcessLauncher: prepared.stageProcessLauncher,
    schedulingHalt: options.schedulingHalt,
    functionRouteInvoker: options.functionRouteInvoker,
    nextEngine: options.nextEngine,
  }).catch(async (err) => {
    await runEffect(
      Effect.gen(function* () {
        const store = yield* RunStoreService;
        yield* store.updateRunStatus(owner, prepared.run.runId, "failed");
      }).pipe(Effect.provide(runStoreFromInstance(prepared.store))),
    ).catch(() => undefined);
    await finaliseStoredRunManifest(prepared.store, owner, prepared.run.runId).catch(
      () => undefined,
    );
    return {
      ok: false as const,
      outcome: "failed" as const,
      runDir: prepared.run.workspaceDir,
      runId: prepared.run.runId,
      reason: err instanceof Error ? err.message : String(err),
    };
  });
  return {
    runId: prepared.run.runId,
    runDir: prepared.run.workspaceDir,
    done,
  };
}

export function resolveTaskPath(taskArg: string, cwd = process.cwd()): string {
  return path.resolve(cwd, taskArg);
}
