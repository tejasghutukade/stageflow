import type { OwnerScope } from "../owner/ownerScope.js";
import { Context, Effect, Layer } from "effect";
import type { StageLogLine } from "../agent/activity.js";
import type { OverviewRunRow } from "./overviewSummary.js";
import type {
  CreateRunInput,
  CreatedRun,
  ListRunStatsFilter,
  ListRunsFilter,
  RunDetail,
  RunMeta,
  RunStatRow,
  RunStatus,
  RunStore,
  RunSummary,
  StageExecution,
  StageExecutionPatch,
  TriggerRecord,
  UpsertTriggerInput,
} from "./port.js";
import type { RunSubmissionRecord } from "./submission.js";
import { toUntypedFailure, type UntypedFailure } from "../effect/errorTag.js";
import { StoreOpenError } from "./sqlite/storeOpenError.js";
import { StoreSchemaError } from "./sqlite/storeSchemaError.js";

export type RunStoreFailure = StoreOpenError | StoreSchemaError | UntypedFailure;

function asStoreReadError(cause: unknown): RunStoreFailure {
  if (cause instanceof StoreOpenError || cause instanceof StoreSchemaError) return cause;
  return toUntypedFailure(cause);
}

/** A store call as an Effect, failing with `RunStoreFailure`. */
export function runStoreAttempt<A>(run: () => Promise<A>): Effect.Effect<A, RunStoreFailure> {
  return Effect.tryPromise({
    try: run,
    catch: asStoreReadError,
  });
}

export class RunStoreService extends Context.Service<
  RunStoreService,
  {
    readonly createRun: (
      input: CreateRunInput,
    ) => Effect.Effect<CreatedRun, RunStoreFailure>;
    readonly readRunMeta: (runId: string) => Effect.Effect<RunMeta, RunStoreFailure>;
    readonly readRun: (runId: string) => Effect.Effect<RunDetail, RunStoreFailure>;
    readonly readRunOrigin: (runId: string) => Effect.Effect<string | null, RunStoreFailure>;
    readonly readTaskYaml: (runId: string) => Effect.Effect<string, RunStoreFailure>;
    readonly readPipelineBody: (
      runId: string,
    ) => Effect.Effect<string | null, RunStoreFailure>;
    readonly getWorkspaceDir: (runId: string) => Effect.Effect<string, RunStoreFailure>;
    readonly tryUpdateRunStatus: (
      runId: string,
      status: RunStatus,
      expectedStatus: RunStatus,
    ) => Effect.Effect<boolean, RunStoreFailure>;
    readonly updateRunStatus: (
      runId: string,
      status: RunStatus,
    ) => Effect.Effect<void, RunStoreFailure>;
    readonly appendStageEvent: (
      runId: string,
      stageId: string,
      event: StageLogLine,
      options?: { attempt?: number },
    ) => Effect.Effect<void, RunStoreFailure>;
    readonly listRuns: (
      filter?: ListRunsFilter,
    ) => Effect.Effect<RunSummary[], RunStoreFailure>;
    readonly listRunStatRows: (
      filter: ListRunStatsFilter,
    ) => Effect.Effect<RunStatRow[], RunStoreFailure>;
    readonly listRunOverviewRows: (
      since: string,
      owner?: OwnerScope,
    ) => Effect.Effect<OverviewRunRow[], RunStoreFailure>;
    readonly getRunBySubmission: (
      key: string,
    ) => Effect.Effect<RunSubmissionRecord | null, RunStoreFailure>;
    readonly findRunByDispatchKey: (
      dispatchKey: string,
    ) => Effect.Effect<CreatedRun | undefined, RunStoreFailure>;
    readonly createStageExecution: (
      runId: string,
      stageId: string,
    ) => Effect.Effect<StageExecution, RunStoreFailure>;
    readonly getStageExecution: (
      runId: string,
      stageId: string,
      attempt: number,
    ) => Effect.Effect<StageExecution, RunStoreFailure>;
    readonly updateStageExecution: (
      runId: string,
      stageId: string,
      attempt: number,
      patch: StageExecutionPatch,
    ) => Effect.Effect<void, RunStoreFailure>;
    readonly listStageExecutions: (
      runId: string,
      stageId: string,
    ) => Effect.Effect<StageExecution[], RunStoreFailure>;
    readonly countStageAttempts: (
      runId: string,
      stageId: string,
    ) => Effect.Effect<number, RunStoreFailure>;
    readonly listInterruptedStageExecutions: () => Effect.Effect<
      StageExecution[],
      Error
    >;
    readonly setCancelReason: (
      runId: string,
      reason: string,
    ) => Effect.Effect<void, RunStoreFailure>;
    readonly deleteRun: (runId: string) => Effect.Effect<void, RunStoreFailure>;
    readonly close: () => Effect.Effect<void, RunStoreFailure>;
    readonly upsertTrigger: (
      input: UpsertTriggerInput,
    ) => Effect.Effect<TriggerRecord, RunStoreFailure>;
    readonly getTrigger: (
      id: string,
    ) => Effect.Effect<TriggerRecord | null, RunStoreFailure>;
    readonly listTriggers: () => Effect.Effect<TriggerRecord[], RunStoreFailure>;
    readonly recordTriggerFired: (
      id: string,
      runId: string,
    ) => Effect.Effect<void, RunStoreFailure>;
    readonly setTriggerNextRun: (
      id: string,
      nextRunAt: string,
    ) => Effect.Effect<void, RunStoreFailure>;
    readonly getTriggerAdapterState: (
      triggerId: string,
      key: string,
    ) => Effect.Effect<string | null, RunStoreFailure>;
    readonly setTriggerAdapterState: (
      triggerId: string,
      key: string,
      value: string,
    ) => Effect.Effect<void, RunStoreFailure>;
    readonly ensureProject: (
      absPath: string,
    ) => Effect.Effect<string, RunStoreFailure>;
    readonly listRegisteredProjects: () => Effect.Effect<string[], RunStoreFailure>;
  }
>()("stageflow/RunStore") {}

export function runStoreFromInstance(store: RunStore) {
  return Layer.succeed(RunStoreService, {
    createRun: (input) => runStoreAttempt(() => store.createRun(input)),
    readRunMeta: (runId) => runStoreAttempt(() => store.readRunMeta(runId)),
    readRun: (runId) => runStoreAttempt(() => store.readRun(runId)),
    readRunOrigin: (runId) => runStoreAttempt(() => store.readRunOrigin(runId)),
    readTaskYaml: (runId) => runStoreAttempt(() => store.readTaskYaml(runId)),
    readPipelineBody: (runId) => runStoreAttempt(() => store.readPipelineBody(runId)),
    getWorkspaceDir: (runId) => runStoreAttempt(() => Promise.resolve(store.getWorkspaceDir(runId))),
    tryUpdateRunStatus: (runId, status, expectedStatus) =>
      runStoreAttempt(() => store.tryUpdateRunStatus(runId, status, expectedStatus)),
    updateRunStatus: (runId, status) =>
      runStoreAttempt(() => store.updateRunStatus(runId, status)),
    appendStageEvent: (runId, stageId, event, options) =>
      runStoreAttempt(() => store.appendStageEvent(runId, stageId, event, options)),
    listRuns: (filter) => runStoreAttempt(() => store.listRuns(filter)),
    listRunStatRows: (filter) => runStoreAttempt(() => store.listRunStatRows(filter)),
    listRunOverviewRows: (since, owner) =>
      runStoreAttempt(() => store.listRunOverviewRows(since, owner)),
    getRunBySubmission: (key) => runStoreAttempt(() => store.getRunBySubmission(key)),
    findRunByDispatchKey: (dispatchKey) =>
      runStoreAttempt(() =>
        store.findRunByDispatchKey
          ? store.findRunByDispatchKey(dispatchKey)
          : Promise.resolve(undefined),
      ),
    createStageExecution: (runId, stageId) =>
      runStoreAttempt(() => store.createStageExecution(runId, stageId)),
    getStageExecution: (runId, stageId, attemptNum) =>
      runStoreAttempt(() => store.getStageExecution(runId, stageId, attemptNum)),
    updateStageExecution: (runId, stageId, attemptNum, patch) =>
      runStoreAttempt(() => store.updateStageExecution(runId, stageId, attemptNum, patch)),
    listStageExecutions: (runId, stageId) =>
      runStoreAttempt(() => store.listStageExecutions(runId, stageId)),
    countStageAttempts: (runId, stageId) =>
      runStoreAttempt(() => store.countStageAttempts(runId, stageId)),
    listInterruptedStageExecutions: () =>
      runStoreAttempt(() => store.listInterruptedStageExecutions()),
    setCancelReason: (runId, reason) =>
      runStoreAttempt(() => store.setCancelReason(runId, reason)),
    deleteRun: (runId) => runStoreAttempt(() => store.deleteRun(runId)),
    close: () => runStoreAttempt(() => store.close()),
    upsertTrigger: (input) => runStoreAttempt(() => store.upsertTrigger(input)),
    getTrigger: (id) => runStoreAttempt(() => store.getTrigger(id)),
    listTriggers: () => runStoreAttempt(() => store.listTriggers()),
    recordTriggerFired: (id, runId) =>
      runStoreAttempt(() => store.recordTriggerFired(id, runId)),
    setTriggerNextRun: (id, nextRunAt) =>
      runStoreAttempt(() => store.setTriggerNextRun(id, nextRunAt)),
    getTriggerAdapterState: (triggerId, key) =>
      runStoreAttempt(() => store.getTriggerAdapterState(triggerId, key)),
    setTriggerAdapterState: (triggerId, key, value) =>
      runStoreAttempt(() => store.setTriggerAdapterState(triggerId, key, value)),
    ensureProject: (absPath) => runStoreAttempt(() => store.ensureProject(absPath)),
    listRegisteredProjects: () =>
      runStoreAttempt(() => store.listRegisteredProjects()),
  });
}
