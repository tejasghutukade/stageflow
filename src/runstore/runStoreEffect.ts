import type { OwnerScope } from "../owner/ownerScope.js";
import { Context, Effect, Layer } from "effect";
import type { StageLogLine } from "../agent/activity.js";
import type { OverviewRunRow } from "./overviewSummary.js";
import type {
  CreateRunInput,
  CreatedRun,
  ListRunStatsFilter,
  ListRunsFilter,
  OwnedRow,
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
    readonly readRunMeta: (owner: OwnerScope, runId: string) => Effect.Effect<RunMeta, RunStoreFailure>;
    readonly readRun: (owner: OwnerScope, runId: string) => Effect.Effect<RunDetail, RunStoreFailure>;
    readonly readRunOrigin: (owner: OwnerScope, runId: string) => Effect.Effect<string | null, RunStoreFailure>;
    readonly readTaskYaml: (owner: OwnerScope, runId: string) => Effect.Effect<string, RunStoreFailure>;
    readonly readPipelineBody: (
      owner: OwnerScope,
      runId: string,
    ) => Effect.Effect<string | null, RunStoreFailure>;
    readonly getWorkspaceDir: (runId: string) => Effect.Effect<string, RunStoreFailure>;
    readonly tryUpdateRunStatus: (
      owner: OwnerScope,
      runId: string,
      status: RunStatus,
      expectedStatus: RunStatus,
    ) => Effect.Effect<boolean, RunStoreFailure>;
    readonly updateRunStatus: (
      owner: OwnerScope,
      runId: string,
      status: RunStatus,
    ) => Effect.Effect<void, RunStoreFailure>;
    readonly appendStageEvent: (
      owner: OwnerScope,
      runId: string,
      stageId: string,
      event: StageLogLine,
      options?: { attempt?: number },
    ) => Effect.Effect<void, RunStoreFailure>;
    readonly listRuns: (
      owner: OwnerScope,
      filter?: ListRunsFilter,
    ) => Effect.Effect<RunSummary[], RunStoreFailure>;
    readonly listRunsAllOwners: (
      filter?: ListRunsFilter,
    ) => Effect.Effect<OwnedRow<RunSummary>[], RunStoreFailure>;
    readonly listRunStatRows: (
      owner: OwnerScope,
      filter: ListRunStatsFilter,
    ) => Effect.Effect<RunStatRow[], RunStoreFailure>;
    readonly listRunOverviewRows: (
      owner: OwnerScope,
      since: string,
    ) => Effect.Effect<OverviewRunRow[], RunStoreFailure>;
    readonly getRunBySubmission: (
      owner: OwnerScope,
      key: string,
    ) => Effect.Effect<RunSubmissionRecord | null, RunStoreFailure>;
    readonly findRunByDispatchKey: (
      owner: OwnerScope,
      dispatchKey: string,
    ) => Effect.Effect<CreatedRun | undefined, RunStoreFailure>;
    readonly createStageExecution: (
      owner: OwnerScope,
      runId: string,
      stageId: string,
    ) => Effect.Effect<StageExecution, RunStoreFailure>;
    readonly getStageExecution: (
      owner: OwnerScope,
      runId: string,
      stageId: string,
      attempt: number,
    ) => Effect.Effect<StageExecution, RunStoreFailure>;
    readonly updateStageExecution: (
      owner: OwnerScope,
      runId: string,
      stageId: string,
      attempt: number,
      patch: StageExecutionPatch,
    ) => Effect.Effect<void, RunStoreFailure>;
    readonly listStageExecutions: (
      owner: OwnerScope,
      runId: string,
      stageId: string,
    ) => Effect.Effect<StageExecution[], RunStoreFailure>;
    readonly countStageAttempts: (
      owner: OwnerScope,
      runId: string,
      stageId: string,
    ) => Effect.Effect<number, RunStoreFailure>;
    readonly listInterruptedStageExecutions: (owner: OwnerScope) => Effect.Effect<
      StageExecution[],
      Error
    >;
    readonly listInterruptedStageExecutionsAllOwners: () => Effect.Effect<
      OwnedRow<StageExecution>[],
      RunStoreFailure
    >;
    readonly setCancelReason: (
      owner: OwnerScope,
      runId: string,
      reason: string,
    ) => Effect.Effect<void, RunStoreFailure>;
    readonly deleteRun: (owner: OwnerScope, runId: string) => Effect.Effect<void, RunStoreFailure>;
    readonly close: () => Effect.Effect<void, RunStoreFailure>;
    readonly upsertTrigger: (
      owner: OwnerScope,
      input: UpsertTriggerInput,
    ) => Effect.Effect<TriggerRecord, RunStoreFailure>;
    readonly getTrigger: (
      owner: OwnerScope,
      id: string,
    ) => Effect.Effect<TriggerRecord | null, RunStoreFailure>;
    readonly listTriggers: (owner: OwnerScope) => Effect.Effect<TriggerRecord[], RunStoreFailure>;
    readonly recordTriggerFired: (
      owner: OwnerScope,
      id: string,
      runId: string,
    ) => Effect.Effect<void, RunStoreFailure>;
    readonly setTriggerNextRun: (
      owner: OwnerScope,
      id: string,
      nextRunAt: string,
    ) => Effect.Effect<void, RunStoreFailure>;
    readonly getTriggerAdapterState: (
      owner: OwnerScope,
      triggerId: string,
      key: string,
    ) => Effect.Effect<string | null, RunStoreFailure>;
    readonly setTriggerAdapterState: (
      owner: OwnerScope,
      triggerId: string,
      key: string,
      value: string,
    ) => Effect.Effect<void, RunStoreFailure>;
    readonly ensureProject: (
      owner: OwnerScope,
      absPath: string,
    ) => Effect.Effect<string, RunStoreFailure>;
    readonly removeProject: (owner: OwnerScope, absPath: string) => Effect.Effect<boolean, RunStoreFailure>;
    readonly listRegisteredProjects: (owner: OwnerScope) => Effect.Effect<string[], RunStoreFailure>;
  }
>()("stageflow/RunStore") {}

export function runStoreFromInstance(store: RunStore) {
  return Layer.succeed(RunStoreService, {
    createRun: (input) => runStoreAttempt(() => store.createRun(input)),
    readRunMeta: (owner, runId) => runStoreAttempt(() => store.readRunMeta(owner, runId)),
    readRun: (owner, runId) => runStoreAttempt(() => store.readRun(owner, runId)),
    readRunOrigin: (owner, runId) => runStoreAttempt(() => store.readRunOrigin(owner, runId)),
    readTaskYaml: (owner, runId) => runStoreAttempt(() => store.readTaskYaml(owner, runId)),
    readPipelineBody: (owner, runId) => runStoreAttempt(() => store.readPipelineBody(owner, runId)),
    getWorkspaceDir: (runId) => runStoreAttempt(() => Promise.resolve(store.getWorkspaceDir(runId))),
    tryUpdateRunStatus: (owner, runId, status, expectedStatus) =>
      runStoreAttempt(() => store.tryUpdateRunStatus(owner, runId, status, expectedStatus)),
    updateRunStatus: (owner, runId, status) =>
      runStoreAttempt(() => store.updateRunStatus(owner, runId, status)),
    appendStageEvent: (owner, runId, stageId, event, options) =>
      runStoreAttempt(() => store.appendStageEvent(owner, runId, stageId, event, options)),
    listRuns: (owner, filter) => runStoreAttempt(() => store.listRuns(owner, filter)),
    listRunsAllOwners: (filter) => runStoreAttempt(() => store.listRunsAllOwners(filter)),
    listRunStatRows: (owner, filter) => runStoreAttempt(() => store.listRunStatRows(owner, filter)),
    listRunOverviewRows: (owner, since) =>
      runStoreAttempt(() => store.listRunOverviewRows(owner, since)),
    getRunBySubmission: (owner, key) => runStoreAttempt(() => store.getRunBySubmission(owner, key)),
    findRunByDispatchKey: (owner, dispatchKey) =>
      runStoreAttempt(() =>
        store.findRunByDispatchKey
          ? store.findRunByDispatchKey(owner, dispatchKey)
          : Promise.resolve(undefined),
      ),
    createStageExecution: (owner, runId, stageId) =>
      runStoreAttempt(() => store.createStageExecution(owner, runId, stageId)),
    getStageExecution: (owner, runId, stageId, attemptNum) =>
      runStoreAttempt(() => store.getStageExecution(owner, runId, stageId, attemptNum)),
    updateStageExecution: (owner, runId, stageId, attemptNum, patch) =>
      runStoreAttempt(() => store.updateStageExecution(owner, runId, stageId, attemptNum, patch)),
    listStageExecutions: (owner, runId, stageId) =>
      runStoreAttempt(() => store.listStageExecutions(owner, runId, stageId)),
    countStageAttempts: (owner, runId, stageId) =>
      runStoreAttempt(() => store.countStageAttempts(owner, runId, stageId)),
    listInterruptedStageExecutions: (owner) =>
      runStoreAttempt(() => store.listInterruptedStageExecutions(owner)),
    listInterruptedStageExecutionsAllOwners: () =>
      runStoreAttempt(() => store.listInterruptedStageExecutionsAllOwners()),
    setCancelReason: (owner, runId, reason) =>
      runStoreAttempt(() => store.setCancelReason(owner, runId, reason)),
    deleteRun: (owner, runId) => runStoreAttempt(() => store.deleteRun(owner, runId)),
    close: () => runStoreAttempt(() => store.close()),
    upsertTrigger: (owner, input) => runStoreAttempt(() => store.upsertTrigger(owner, input)),
    getTrigger: (owner, id) => runStoreAttempt(() => store.getTrigger(owner, id)),
    listTriggers: (owner) => runStoreAttempt(() => store.listTriggers(owner)),
    recordTriggerFired: (owner, id, runId) =>
      runStoreAttempt(() => store.recordTriggerFired(owner, id, runId)),
    setTriggerNextRun: (owner, id, nextRunAt) =>
      runStoreAttempt(() => store.setTriggerNextRun(owner, id, nextRunAt)),
    getTriggerAdapterState: (owner, triggerId, key) =>
      runStoreAttempt(() => store.getTriggerAdapterState(owner, triggerId, key)),
    setTriggerAdapterState: (owner, triggerId, key, value) =>
      runStoreAttempt(() => store.setTriggerAdapterState(owner, triggerId, key, value)),
    ensureProject: (owner, absPath) => runStoreAttempt(() => store.ensureProject(owner, absPath)),
    removeProject: (owner, absPath) => runStoreAttempt(() => store.removeProject(owner, absPath)),
    listRegisteredProjects: (owner) =>
      runStoreAttempt(() => store.listRegisteredProjects(owner)),
  });
}
