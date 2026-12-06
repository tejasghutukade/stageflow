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
import type {
  CreateEvalRunInput,
  EvalCaseInput,
  EvalCaseRow,
  EvalResultInput,
  EvalResultWithGrades,
  EvalReviewPatch,
  EvalReviewRow,
  EvalRunPage,
  EvalRunProgress,
  EvalRunRow,
  FinishEvalRunInput,
  ListEvalRunsQuery,
} from "../evals/storeTypes.js";
import type { SuggestionStatus } from "../evals/triage/constants.js";
import type { SuggestionInput, SuggestionRow } from "../evals/triage/types.js";
import { toUntypedFailure, type UntypedFailure } from "../effect/errorTag.js";
import { StoreOpenError } from "./sqlite/storeOpenError.js";
import { StoreSchemaError } from "./sqlite/storeSchemaError.js";

export type RunStoreFailure = StoreOpenError | StoreSchemaError | UntypedFailure;

function asStoreReadError(cause: unknown): RunStoreFailure {
  if (cause instanceof StoreOpenError || cause instanceof StoreSchemaError) return cause;
  return toUntypedFailure(cause);
}

function attempt<A>(run: () => Promise<A>): Effect.Effect<A, RunStoreFailure> {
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
    readonly createEvalRun: (
      input: CreateEvalRunInput,
    ) => Effect.Effect<EvalRunRow, RunStoreFailure>;
    readonly insertEvalCases: (
      evalRunId: string,
      cases: EvalCaseInput[],
    ) => Effect.Effect<void, RunStoreFailure>;
    readonly upsertEvalResult: (
      result: EvalResultInput,
    ) => Effect.Effect<void, RunStoreFailure>;
    readonly updateEvalRunProgress: (
      evalRunId: string,
      progress: EvalRunProgress,
    ) => Effect.Effect<void, RunStoreFailure>;
    readonly finishEvalRun: (
      evalRunId: string,
      input: FinishEvalRunInput,
    ) => Effect.Effect<void, RunStoreFailure>;
    readonly getEvalRun: (
      evalRunId: string,
    ) => Effect.Effect<EvalRunRow | null, RunStoreFailure>;
    readonly listEvalRuns: (
      query: ListEvalRunsQuery,
    ) => Effect.Effect<EvalRunPage, RunStoreFailure>;
    readonly listEvalResults: (
      evalRunId: string,
    ) => Effect.Effect<EvalResultWithGrades[], RunStoreFailure>;
    readonly getEvalCases: (
      evalRunId: string,
    ) => Effect.Effect<EvalCaseRow[], RunStoreFailure>;
    readonly putEvalReview: (
      evalRunId: string,
      caseId: string,
      repeatIndex: number,
      patch: EvalReviewPatch,
    ) => Effect.Effect<EvalReviewRow, RunStoreFailure>;
    readonly getEvalReviews: (
      evalRunId: string,
    ) => Effect.Effect<EvalReviewRow[], RunStoreFailure>;
    readonly upsertEvalSuggestions: (
      evalRunId: string,
      inputs: SuggestionInput[],
    ) => Effect.Effect<SuggestionRow[], RunStoreFailure>;
    readonly listEvalSuggestions: (
      evalRunId: string,
      status?: SuggestionStatus,
    ) => Effect.Effect<SuggestionRow[], RunStoreFailure>;
    readonly dismissEvalSuggestions: (
      evalRunId: string,
      ids: string[],
    ) => Effect.Effect<number, RunStoreFailure>;
    readonly acceptEvalSuggestions: (
      evalRunId: string,
      ids: string[],
    ) => Effect.Effect<{ accepted: number; tagged: number }, RunStoreFailure>;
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
    createRun: (input) => attempt(() => store.createRun(input)),
    readRunMeta: (runId) => attempt(() => store.readRunMeta(runId)),
    readRun: (runId) => attempt(() => store.readRun(runId)),
    readRunOrigin: (runId) => attempt(() => store.readRunOrigin(runId)),
    readTaskYaml: (runId) => attempt(() => store.readTaskYaml(runId)),
    readPipelineBody: (runId) => attempt(() => store.readPipelineBody(runId)),
    getWorkspaceDir: (runId) => attempt(() => Promise.resolve(store.getWorkspaceDir(runId))),
    tryUpdateRunStatus: (runId, status, expectedStatus) =>
      attempt(() => store.tryUpdateRunStatus(runId, status, expectedStatus)),
    updateRunStatus: (runId, status) =>
      attempt(() => store.updateRunStatus(runId, status)),
    appendStageEvent: (runId, stageId, event, options) =>
      attempt(() => store.appendStageEvent(runId, stageId, event, options)),
    listRuns: (filter) => attempt(() => store.listRuns(filter)),
    listRunStatRows: (filter) => attempt(() => store.listRunStatRows(filter)),
    listRunOverviewRows: (since) =>
      attempt(() => store.listRunOverviewRows(since)),
    getRunBySubmission: (key) => attempt(() => store.getRunBySubmission(key)),
    findRunByDispatchKey: (dispatchKey) =>
      attempt(() =>
        store.findRunByDispatchKey
          ? store.findRunByDispatchKey(dispatchKey)
          : Promise.resolve(undefined),
      ),
    createStageExecution: (runId, stageId) =>
      attempt(() => store.createStageExecution(runId, stageId)),
    getStageExecution: (runId, stageId, attemptNum) =>
      attempt(() => store.getStageExecution(runId, stageId, attemptNum)),
    updateStageExecution: (runId, stageId, attemptNum, patch) =>
      attempt(() => store.updateStageExecution(runId, stageId, attemptNum, patch)),
    listStageExecutions: (runId, stageId) =>
      attempt(() => store.listStageExecutions(runId, stageId)),
    countStageAttempts: (runId, stageId) =>
      attempt(() => store.countStageAttempts(runId, stageId)),
    listInterruptedStageExecutions: () =>
      attempt(() => store.listInterruptedStageExecutions()),
    setCancelReason: (runId, reason) =>
      attempt(() => store.setCancelReason(runId, reason)),
    deleteRun: (runId) => attempt(() => store.deleteRun(runId)),
    close: () => attempt(() => store.close()),
    createEvalRun: (input) => attempt(() => store.createEvalRun(input)),
    insertEvalCases: (evalRunId, cases) =>
      attempt(() => store.insertEvalCases(evalRunId, cases)),
    upsertEvalResult: (result) => attempt(() => store.upsertEvalResult(result)),
    updateEvalRunProgress: (evalRunId, progress) =>
      attempt(() => store.updateEvalRunProgress(evalRunId, progress)),
    finishEvalRun: (evalRunId, input) =>
      attempt(() => store.finishEvalRun(evalRunId, input)),
    getEvalRun: (evalRunId) => attempt(() => store.getEvalRun(evalRunId)),
    listEvalRuns: (query) => attempt(() => store.listEvalRuns(query)),
    listEvalResults: (evalRunId) =>
      attempt(() => store.listEvalResults(evalRunId)),
    getEvalCases: (evalRunId) => attempt(() => store.getEvalCases(evalRunId)),
    putEvalReview: (evalRunId, caseId, repeatIndex, patch) =>
      attempt(() => store.putEvalReview(evalRunId, caseId, repeatIndex, patch)),
    getEvalReviews: (evalRunId) =>
      attempt(() => store.getEvalReviews(evalRunId)),
    upsertEvalSuggestions: (evalRunId, inputs) =>
      attempt(() => store.upsertEvalSuggestions(evalRunId, inputs)),
    listEvalSuggestions: (evalRunId, status) =>
      attempt(() => store.listEvalSuggestions(evalRunId, status)),
    dismissEvalSuggestions: (evalRunId, ids) =>
      attempt(() => store.dismissEvalSuggestions(evalRunId, ids)),
    acceptEvalSuggestions: (evalRunId, ids) =>
      attempt(() => store.acceptEvalSuggestions(evalRunId, ids)),
    upsertTrigger: (input) => attempt(() => store.upsertTrigger(input)),
    getTrigger: (id) => attempt(() => store.getTrigger(id)),
    listTriggers: () => attempt(() => store.listTriggers()),
    recordTriggerFired: (id, runId) =>
      attempt(() => store.recordTriggerFired(id, runId)),
    setTriggerNextRun: (id, nextRunAt) =>
      attempt(() => store.setTriggerNextRun(id, nextRunAt)),
    getTriggerAdapterState: (triggerId, key) =>
      attempt(() => store.getTriggerAdapterState(triggerId, key)),
    setTriggerAdapterState: (triggerId, key, value) =>
      attempt(() => store.setTriggerAdapterState(triggerId, key, value)),
    ensureProject: (absPath) => attempt(() => store.ensureProject(absPath)),
    listRegisteredProjects: () =>
      attempt(() => store.listRegisteredProjects()),
  });
}
