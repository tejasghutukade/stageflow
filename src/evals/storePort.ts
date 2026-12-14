import type { OwnerScope } from "../owner/ownerScope.js";
import type { EvalTargetKind } from "./constants.js";
import type {
  CreateEvalRunInput,
  EvalCalibrationInput,
  EvalCalibrationRow,
  EvalCaseInput,
  EvalCaseRow,
  EvalGraderLabelPatch,
  EvalGraderLabelRow,
  EvalGraderVersionInput,
  EvalResultInput,
  EvalResultWithGrades,
  EvalReviewPatch,
  EvalReviewRow,
  EvalRunPage,
  EvalRunProgress,
  EvalRunRow,
  FinishEvalRunInput,
  ListEvalRunsQuery,
} from "./storeTypes.js";
import type { SuggestionStatus } from "./triage/constants.js";
import type { SuggestionInput, SuggestionRow } from "./triage/types.js";

/**
 * Eval rows behind one interface: runs, cases, results with grades, reviews and tags, grader
 * versions, grader labels, calibrations and failure suggestions. Every method is async and takes
 * the owner scope first; a row another owner wrote is invisible, as if it did not exist.
 *
 * Only storage lives here. The numbers stay in `stats.ts`, `scoring.ts` and `compare.ts`.
 */
export interface EvalStorePort {
  /** Numbers the run per `(owner, projectRoot, evalId)` and creates its counter in the same write. */
  createEvalRun(owner: OwnerScope, input: CreateEvalRunInput): Promise<EvalRunRow>;
  insertEvalCases(owner: OwnerScope, evalRunId: string, cases: EvalCaseInput[]): Promise<void>;
  /** Result row and its grade rows in one write; replaces any earlier grades for the same result. */
  upsertEvalResult(owner: OwnerScope, result: EvalResultInput): Promise<void>;
  /** Throws `EVAL_RUN_NOT_FOUND` for a run the owner does not have. */
  updateEvalRunProgress(owner: OwnerScope, evalRunId: string, progress: EvalRunProgress): Promise<void>;
  /** Throws `EVAL_RUN_NOT_FOUND` for a run the owner does not have. */
  finishEvalRun(owner: OwnerScope, evalRunId: string, input: FinishEvalRunInput): Promise<void>;
  getEvalRun(owner: OwnerScope, evalRunId: string): Promise<EvalRunRow | null>;
  getEvalRunByNumber(owner: OwnerScope, projectRoot: string, evalId: string, runNumber: number): Promise<EvalRunRow | null>;
  /** Newest first, keyset paged. */
  listEvalRuns(owner: OwnerScope, query: ListEvalRunsQuery): Promise<EvalRunPage>;
  /** In case position order, then repeat. */
  listEvalResults(owner: OwnerScope, evalRunId: string): Promise<EvalResultWithGrades[]>;
  getEvalResultsForCase(owner: OwnerScope, evalRunId: string, caseId: string): Promise<EvalResultWithGrades[]>;
  getEvalCases(owner: OwnerScope, evalRunId: string): Promise<EvalCaseRow[]>;
  /** `tags` replaces the tag set and is accepted only for results with `passed = 0`. */
  putEvalReview(
    owner: OwnerScope,
    evalRunId: string,
    caseId: string,
    repeatIndex: number,
    patch: EvalReviewPatch,
  ): Promise<EvalReviewRow>;
  getEvalReviews(owner: OwnerScope, evalRunId: string): Promise<EvalReviewRow[]>;
  /** `label: null` clears. Rejects a result that does not exist. */
  putEvalGraderLabel(
    owner: OwnerScope,
    evalRunId: string,
    caseId: string,
    repeatIndex: number,
    graderId: string,
    patch: EvalGraderLabelPatch,
  ): Promise<EvalGraderLabelRow | null>;
  listEvalGraderLabels(owner: OwnerScope, evalRunId: string): Promise<EvalGraderLabelRow[]>;
  /** Which results a grader graded in a run, keys only. */
  listGradedResultKeys(
    owner: OwnerScope,
    evalRunId: string,
    graderId: string,
  ): Promise<Array<{ caseId: string; repeatIndex: number }>>;
  /** Across all runs of the eval, newest label first. */
  listEvalGraderLabelsForEval(
    owner: OwnerScope,
    projectRoot: string,
    evalId: string,
    graderId: string,
  ): Promise<EvalGraderLabelRow[]>;
  insertEvalCalibration(owner: OwnerScope, input: EvalCalibrationInput): Promise<EvalCalibrationRow>;
  /** Newest first. Candidate (unsaved-rubric) calibrations are included only on request. */
  listEvalCalibrations(
    owner: OwnerScope,
    projectRoot: string,
    evalId: string,
    graderId?: string,
    includeCandidates?: boolean,
    limit?: number,
  ): Promise<EvalCalibrationRow[]>;
  /** The eval's failure-type vocabulary, most recently used first. */
  listFailureTypes(owner: OwnerScope, projectRoot: string, evalId: string): Promise<string[]>;
  /** Inserts unseen grader hashes with the next ordinal per grader id; returns grader id to ordinal. */
  recordGraderVersions(
    owner: OwnerScope,
    projectRoot: string,
    evalId: string,
    graders: EvalGraderVersionInput[],
  ): Promise<Record<string, number>>;
  /**
   * Deletes the eval run with its cases, results, grades, reviews, tags, labels and suggestions in
   * one write; returns the stage run ids it started so the caller can delete those runs.
   */
  deleteEvalRun(owner: OwnerScope, evalRunId: string): Promise<string[]>;
  /** Distinct non-null result subject refs (stage run ids or agent session ids) when the run's target kind matches. */
  listEvalSubjectRefs(owner: OwnerScope, evalRunId: string, targetKind: EvalTargetKind): Promise<string[]>;
  /** Inserts or replaces pending suggestions (accepted and dismissed are kept); returns the rows written. */
  upsertEvalSuggestions(owner: OwnerScope, evalRunId: string, inputs: SuggestionInput[]): Promise<SuggestionRow[]>;
  listEvalSuggestions(owner: OwnerScope, evalRunId: string, status?: SuggestionStatus): Promise<SuggestionRow[]>;
  /** Pending only; returns how many changed. */
  dismissEvalSuggestions(owner: OwnerScope, evalRunId: string, ids: string[]): Promise<number>;
  /** Pending only; adds the failure type and `bucket:` tags through the review write path, in one write. */
  acceptEvalSuggestions(owner: OwnerScope, evalRunId: string, ids: string[]): Promise<{ accepted: number; tagged: number }>;
  /**
   * Every owner that holds at least one eval run, sorted by id. Host maintenance only (boot recovery,
   * session sweeps), which runs outside any request; no request path calls it.
   */
  listEvalOwners(): Promise<OwnerScope[]>;
}

/** The eval rows and the owner a read is for: what the read model helpers take as `store`. */
export type EvalScope = { readonly evals: EvalStorePort; readonly owner: OwnerScope };

export function evalScope(store: { readonly evals: EvalStorePort }, owner: OwnerScope): EvalScope {
  return { evals: store.evals, owner };
}
