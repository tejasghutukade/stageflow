import type { ProviderErrorDetail } from "../types/providerError.js";
import type { StageLogLine } from "../agent/activity.js";
import type { ConfigOriginRecord } from "../config/configOrigin.js";
import type { RunSubmission, RunSubmissionRecord } from "./submission.js";
import { predecessorEdges } from "../config/pipelineNeeds.js";
import type { AskOperatorPrompt } from "../tools/askOperator.js";
import type { StageEnvelope } from "../types/envelope.js";
import type {
  FeedbackLoopConfig,
  InlinePipelineDefinition,
  ResolvedPipelineDag,
} from "../types/pipeline.js";
import type { CompletionCheck } from "../types/completion.js";
import type { StageGateKind } from "../types/stage.js";
import type { StageUsage } from "../types/usage.js";
import type { OverviewRunRow } from "./overviewSummary.js";
import type { EvalStorePort } from "../evals/storePort.js";
import type { FunctionStorePort } from "../functions/storePort.js";
import type { A2aStorePort } from "../a2a/storePort.js";
import type { ArtifactExpiredReason } from "../artifacts/record.js";
import type { OwnerScope } from "../owner/ownerScope.js";
import type { OperatorActor } from "../types/operatorActor.js";
import type { RevisionStore } from "../catalog/revisionStore.js";

export type { ConfigOriginRecord };

export type RunStatus =
  | "created"
  | "queued"
  | "running"
  | "succeeded"
  | "failed"
  | "cancelled";

export type RunPipelineDagSnapshot = ResolvedPipelineDag & {
  stage_ids: string[];
  gate_kinds?: Record<string, StageGateKind[]>;
  /** IR: per-stage clone assignment schema. YAML: `io.input.schema`. */
  clone_input_schema?: Record<string, unknown>;
};

export type StageReadiness =
  | "blocked"
  | "ready"
  | "running"
  | "waiting"
  | "interrupted"
  | "succeeded"
  | "failed"
  | "skipped";

export type PipelineTrackNode = {
  stage_id: string;
  status: StageSnapshot["status"];
  readiness: StageReadiness;
  layer: number;
  layer_order: number;
  blocked_by?: string[];
  gate_kinds?: StageGateKind[];
  attempt_count?: number;
  definition_id?: string;
  feedback_loop?: { target: string };
};

export type PipelineTrackEdge = {
  from: string;
  to: string;
  envelope_summary?: string;
};

export type PipelineTrackProjection = {
  nodes: PipelineTrackNode[];
  edges: PipelineTrackEdge[];
};

export type RunOrigin = "eval" | "ui" | "cli" | "mcp";

/** A run's pipeline, project, status and origin, as stored. */
export type RunIdentity = {
  pipelineId: string;
  projectRoot: string | null;
  status: string;
  finishedAt: string | null;
  origin: string | null;
};

export type RunTerminalEvent = {
  /** The owner that started the run. */
  owner: OwnerScope;
  runId: string;
  status: "succeeded" | "failed" | "cancelled";
  finishedAt: string;
};

export type RunTerminalHook = (event: RunTerminalEvent) => void;

export type RunMeta = {
  run_id: string;
  pipeline_id: string;
  created_at: string;
  status?: RunStatus;
  task_id?: string;
  updated_at?: string;
  checkout_root?: string;
  git_sha?: string;
  ci_pr_url?: string;
  ci_job_url?: string;
  pipeline_dag?: RunPipelineDagSnapshot;
  pipeline_path?: string;
  task_path?: string;
  project_root?: string;
  /** Hash of the catalog revision the run is pinned to; absent for inline pipelines and runs from before revisions. */
  catalog_revision?: string;
  repository?: string;
  ref?: string;
  resolved_sha?: string;
  run_branch?: string;
  git_author_name?: string;
  git_author_email?: string;
  cancel_reason?: string;
  finished_at?: string;
  slimmed_at?: string;
  disk_bytes?: number;
  disk_measured_at?: string;
  config_origins?: ConfigOriginRecord[];
  pipeline_source?: "inline" | "path";
  caller_id?: string;
  /** `eval` for stage runs started by an eval run; absent for normal runs. */
  origin?: Extract<RunOrigin, "eval">;
  run_manifest?: unknown;
  skip_gates?: boolean;
  /** Owner that started the run. Not exposed on HTTP, MCP, or CLI JSON. */
  ownerScope: string;
  /** Which engine drives the run. Absent on readers that predate the column; treated as `current`. */
  engine?: "current" | "next";
  /**
   * Parsed inline pipeline body for stage-worker reload when there is no
   * pipeline_path. Derived from stored pipeline_body.
   */
  inline_pipeline?: InlinePipelineDefinition;
};

export type CreatedRun = {
  runId: string;
  /** False when a durable dispatch key already belongs to this run. */
  created?: boolean;
  /** Opaque agent workspace path (artifacts live under this tree). */
  workspaceDir: string;
};

/** Persisted stage log line (activity or lifecycle) with optional timestamp. */
export type StageLogEvent = StageLogLine & {
  at?: string;
};

export type StageSnapshot = {
  stage_id: string;
  definition_id?: string;
  status:
    | "pending"
    | "running"
    | "waiting_for_input"
    | "interrupted"
    | "succeeded"
    | "failed"
    | "skipped";
  events: StageLogEvent[];
  envelope: StageEnvelope | null;
  artifacts: string[];
  last_at?: string;
  pending_prompt?: AskOperatorPrompt;
  attempt_count: number;
  /** Total $ spent on this stage across every attempt; omitted when no attempt reported usage. */
  cost_usd?: number;
  usage?: StageUsage;
};

export type FunctionRouteRecord =
  | {
      status: "selected";
      nextStageIds: string[];
      reason?: string;
      cloneExpansion?: "pending" | "done" | "not_needed";
    }
  | { status: "error"; code?: string; message?: string };

export type StageExecution = {
  run_id: string;
  stage_id: string;
  attempt: number;
  status: StageSnapshot["status"];
  verification_outcome: VerificationOutcome;
  started_at?: string;
  finished_at?: string;
  envelope: StageEnvelope | null;
  cost_usd?: number;
  usage?: StageUsage;
  auto_resume_count: number;
  function_route?: FunctionRouteRecord | null;
};

export type StageExecutionPatch = {
  status?: StageSnapshot["status"];
  verification_outcome?: VerificationOutcome;
  started_at?: string;
  finished_at?: string;
  envelope?: StageEnvelope | null;
  cost_usd?: number;
  usage?: StageUsage;
  auto_resume_count?: number;
  function_route?: FunctionRouteRecord | null;
};

/** The durable disposition of completion verification for one stage attempt. */
export type VerificationOutcome = "not_run" | "passed" | "failed" | "error";

/** The lifecycle state of one independently-run completion check. */
export type VerificationCheckStatus =
  | "pending"
  | "running"
  | "passed"
  | "failed"
  | "skipped";

/**
 * Durable evidence for one check in one stage execution attempt.
 *
 * `evidence` is intentionally JSON-shaped: each checker owns its evidence
 * schema (for example, command output metadata or an artifact digest), while
 * the run store preserves it without privileging a particular checker.
 */
export type VerificationCheckResult = {
  run_id: string;
  stage_id: string;
  attempt: number;
  check_id: string;
  check_type: CompletionCheck["type"];
  status: VerificationCheckStatus;
  started_at?: string;
  finished_at?: string;
  evidence?: Record<string, unknown>;
};

/** Input for creating or updating a verification-check lifecycle record. */
export type VerificationCheckResultPatch = {
  check_id: string;
  check_type: CompletionCheck["type"];
  status: VerificationCheckStatus;
  started_at?: string;
  finished_at?: string;
  evidence?: Record<string, unknown>;
};

/** Durable lifecycle for one source-owned feedback-loop policy in a run. */
export type FeedbackLoopState =
  | "active"
  | "waiting_for_human"
  | "continued"
  | "abandoned"
  | "completed";

/** Durable lifecycle for one accepted send-back through a feedback loop. */
export type FeedbackReplayStatus =
  | "scheduled"
  | "active"
  | "waiting_for_human"
  | "completed"
  | "failed"
  | "superseded";

/** Lifecycle for one persistent stage's pass within a feedback replay. */
export type FeedbackReplayStagePassStatus =
  | "pending"
  | "running"
  | "waiting"
  | "succeeded"
  | "failed"
  | "superseded";

/** Active/history state for a dynamic clone cohort created by a fork parent. */
export type ForkGenerationStatus = "active" | "completed" | "superseded";

/** Deferred over-limit send_back awaiting a human feedback-loop decision. */
export type DeferredFeedbackSendBack = {
  target: string;
  feedback_envelope: StageEnvelope;
  source_attempt: number;
};

export type FeedbackLoopRecord = {
  run_id: string;
  loop_id: string;
  source_stage_id: string;
  source_attempt: number;
  policy: FeedbackLoopConfig;
  state: FeedbackLoopState;
  current_replay_id?: string;
  current_replay_number?: number;
  deferred_send_back?: DeferredFeedbackSendBack;
  created_at: string;
  updated_at: string;
};

export type FeedbackReplayRecord = {
  run_id: string;
  replay_id: string;
  loop_id: string;
  source_stage_id: string;
  source_attempt: number;
  target_stage_id: string;
  /** One-based accepted send-back count for this loop. */
  replay_number: number;
  max_replays: number;
  replay_session: FeedbackLoopConfig["replay_session"];
  route_stage_ids: string[];
  feedback_envelope: StageEnvelope;
  status: FeedbackReplayStatus;
  created_at: string;
  updated_at: string;
};

export type FeedbackReplayStagePassRecord = {
  run_id: string;
  replay_id: string;
  stage_id: string;
  /** Execution attempt whose session this pass resumes or newly creates. */
  stage_attempt: number;
  /** Immutable attempt whose Pi session resume targets; never rebound. */
  session_origin_attempt?: number;
  session_mode: FeedbackLoopConfig["replay_session"];
  status: FeedbackReplayStagePassStatus;
  started_at?: string;
  finished_at?: string;
  emitted_envelope?: StageEnvelope;
};

export type ForkGenerationRecord = {
  run_id: string;
  generation_id: string;
  /** Undefined for an initial fan-out that is not part of a replay. */
  replay_id?: string;
  fork_parent_stage_id: string;
  generation_number: number;
  clone_stage_ids: string[];
  status: ForkGenerationStatus;
  created_at: string;
  updated_at: string;
};

export type CreateFeedbackLoopInput = Omit<
  FeedbackLoopRecord,
  "run_id" | "state" | "current_replay_id" | "current_replay_number" | "created_at" | "updated_at"
> & {
  state?: FeedbackLoopState;
};

export type FeedbackLoopPatch = Partial<
  Pick<
    FeedbackLoopRecord,
    | "state"
    | "current_replay_id"
    | "current_replay_number"
    | "policy"
  >
> & {
  /** Set to clear a previously deferred send_back. */
  deferred_send_back?: DeferredFeedbackSendBack | null;
};

export type CreateFeedbackReplayInput = Omit<
  FeedbackReplayRecord,
  "run_id" | "status" | "created_at" | "updated_at"
> & {
  status?: FeedbackReplayStatus;
};

export type FeedbackReplayPatch = Partial<Pick<FeedbackReplayRecord, "status">>;

export type CreateFeedbackReplayStagePassInput = Omit<
  FeedbackReplayStagePassRecord,
  "run_id" | "status" | "started_at" | "finished_at" | "emitted_envelope"
> & {
  status?: FeedbackReplayStagePassStatus;
  started_at?: string;
  finished_at?: string;
  emitted_envelope?: StageEnvelope;
};

export type FeedbackReplayStagePassPatch = Partial<
  Pick<FeedbackReplayStagePassRecord, "status" | "stage_attempt">
> & {
  started_at?: string | null;
  finished_at?: string | null;
  emitted_envelope?: StageEnvelope | null;
};

export type CreateForkGenerationInput = Omit<
  ForkGenerationRecord,
  "run_id" | "status" | "created_at" | "updated_at"
> & {
  status?: ForkGenerationStatus;
};

export type ForkGenerationPatch = Partial<Pick<ForkGenerationRecord, "status">>;

/** Durable registration of a catalog-owned `*.trigger.yaml` definition. */
export type TriggerRecord = {
  id: string;
  definition_ref: string;
  enabled: boolean;
  last_fired_at?: string;
  last_run_id?: string;
  next_run_at?: string;
  created_at: string;
  updated_at: string;
};

export type UpsertTriggerInput = {
  id: string;
  definitionRef: string;
  enabled: boolean;
};

export type CompactStage = {
  id: string;
  status: StageSnapshot["status"];
  attempt_count: number;
  definition_id?: string;
  cost_usd?: number;
};

export type RunBindingCompact = {
  kind: "repository" | "checkout" | "unbound";
  repository?: string;
  ref?: string;
  resolved_sha?: string;
};

export type RunBindingDetail = RunBindingCompact & {
  run_branch?: string;
  checkout_root?: string;
};

export type RunSummary = {
  run_id: string;
  pipeline_id: string;
  task_id?: string;
  pipeline_path?: string;
  task_path?: string;
  project_root?: string;
  pipeline_source?: "inline" | "path";
  status: RunStatus;
  created_at: string;
  updated_at?: string;
  binding: RunBindingCompact;
  stages: CompactStage[];
  /** Present when a stage is waiting_for_input (first such stage). */
  waiting_stage_id?: string;
  /** All stages waiting_for_input in declaration order; omitted when none. */
  waiting_stage_ids?: string[];
  /** Short prompt text for Today triage; omitted when not waiting. */
  waiting_summary?: string;
  waiting_kind?: AskOperatorPrompt["kind"] | "feedback_loop_decision";
  waiting_prompt_id?: string;
  waiting_artifacts?: string[];
  waiting_questions?: string[];
  failed_stage_id?: string;
  failed_reason?: string;
  /** Set when `failed_stage_id` failed on a provider error. */
  failed_provider_error?: ProviderErrorDetail;
  /** The operator whose action failed `failed_stage_id`, and when. */
  failed_by?: OperatorActor & { at?: string };
  /** The active loop, when a run is currently replaying or awaiting a decision. */
  active_feedback_loop?: FeedbackLoopRecord;
  /** Sum of every stage's cost_usd; omitted when no stage reported usage. */
  total_cost_usd?: number;
  /** Every token the stages' usage counts (input, output, cache read, cache write); omitted when no stage reported usage. */
  total_tokens?: number;
  cancel_reason?: string;
  finished_at?: string;
  slimmed_at?: string;
  disk_bytes?: number;
  disk_measured_at?: string;
};

export type RunDetail = Omit<RunSummary, "stages" | "binding"> & {
  binding: RunBindingDetail;
  task_yaml: string;
  stages: StageSnapshot[];
  pipeline_track: PipelineTrackProjection;
  /** Append-only feedback-loop and replay history, ordered by creation. */
  feedback_loops: FeedbackLoopHistory[];
  config_origins?: ConfigOriginRecord[];
  caller_id?: string;
  run_manifest?: unknown;
  /** Pinned catalog revision hash; null for inline pipelines and runs started before revisions. */
  catalog_revision: string | null;
};

export type FeedbackLoopHistory = {
  loop: FeedbackLoopRecord;
  replays: Array<{
    replay: FeedbackReplayRecord;
    stage_passes: FeedbackReplayStagePassRecord[];
    fork_generations: ForkGenerationRecord[];
  }>;
  /** Fork cohorts not associated with a replay, for example the first pass. */
  fork_generations: ForkGenerationRecord[];
};

export type CreateRunInput = {
  dispatchKey?: string;
  submission?: RunSubmission;
  runId?: string;
  pipelineId: string;
  taskYaml: string;
  taskId?: string;
  checkoutRoot?: string;
  gitSha?: string;
  ciPrUrl?: string;
  ciJobUrl?: string;
  pipelineDag?: RunPipelineDagSnapshot;
  pipelinePath?: string;
  taskPath?: string;
  projectRoot?: string;
  /** Hash of the stored catalog revision this run pins; null for inline pipelines. */
  catalogRevision: string | null;
  repository?: string;
  ref?: string;
  resolvedSha?: string;
  runBranch?: string;
  gitAuthorName?: string;
  gitAuthorEmail?: string;
  status?: RunStatus;
  pipelineSource?: "inline" | "path";
  /** Durable JSON string stored in pipeline_body. Prefer this for slots writers. */
  pipelineBody?: string;
  /**
   * Convenience for callers/tests that have a parsed inline pipeline.
   * Stored as pipeline_body JSON; surfaced back as meta.inline_pipeline on read.
   */
  inlinePipeline?: InlinePipelineDefinition;
  callerId?: string;
  /**
   * Stored in `runs.origin`. `eval` is returned on run meta and excluded from
   * normal lists. `ui`, `cli`, and `mcp` are kept for product telemetry and
   * omitted from run meta. Eval, triggers, schedules, and A2A omit it, so
   * those runs emit no `run_finished`.
   */
  origin?: RunOrigin;
  /** `next` when the run was started with `SF_ENGINE=next` and the pipeline can run on it. */
  engine?: "current" | "next";
  runManifest?: unknown;
  skipGates?: boolean;
  owner: OwnerScope;
};

export type ListRunsFilter = {
  status?: RunStatus;
  /** ISO timestamp; keep runs with created_at >= since */
  since?: string;
  /** Match pipeline_id or pipeline_path */
  pipeline?: string;
  caller_id?: string;
  /** Default (undefined) hides eval stage runs; `"any"` includes them; `"eval"` returns only them. */
  origin?: Extract<RunOrigin, "eval"> | "any";
};

/** Light rows for run_stats. Inclusive window on created_at. Eval-origin runs are omitted. */
export type RunStatRow = {
  pipeline_id: string;
  status: RunStatus;
  created_at: string;
};

export type ListRunStatsFilter = {
  since: string;
  until: string;
  status?: RunStatus;
  pipeline?: string;
};

/** A row from a sweep across every owner, with the owner to pass to the run's other calls. */
export type OwnedRow<T> = { owner: OwnerScope; row: T };

/** One trigger fire: the run it started, or for a failed fire no run and an error code. */
export type TriggerFireRecord = {
  fired_at: string;
  run_id: string | null;
  error_code?: string;
  error?: string;
};

/**
 * Persistence port for pipeline run state.
 * Every call that reads or writes an owner's rows takes that owner first. A run, trigger or
 * project of another owner reads as missing (`Run not found: …` for a run). Sweeps that need
 * every owner use the `…AllOwners` methods.
 * Call sites should prefer CreatedRun.workspaceDir from createRun over
 * getWorkspaceDir; the latter returns the opaque run workspace root when a
 * run id is all you have (catalog / rehydrate).
 */
export interface RunStore {
  /** Pipeline revisions that runs pin. */
  readonly revisions: RevisionStore;
  /** Eval runs, results, reviews, labels, calibrations and suggestions. */
  readonly evals: EvalStorePort;
  /** Function definitions, revisions, pins and invocation history. */
  readonly functions: FunctionStorePort;
  /** A2A tasks, contexts, message tombstones and artifact rows. */
  readonly a2a: A2aStorePort;
  /** Gives the store the Host's artifact refresh so it can sweep refreshing artifacts. Stores without artifacts ignore it. */
  setArtifactRefresh?(refresh: import("../artifacts/refresh.js").ArtifactRefresh | undefined): void;
  /**
   * Gives the store the Host's artifact store, so run expiry, deletion and the indexed-artifact methods
   * below write the same artifact rows the Host serves. Default: the store's own index, if it has one.
   */
  setArtifactStore?(artifacts: import("../artifacts/storePort.js").ArtifactStorePort | undefined): void;
  /** Checkpoint WAL (when applicable) and release the store connection. */
  close(): Promise<void>;
  /**
   * Consistent compacted snapshot of the live DB via `VACUUM INTO`.
   * Only SqliteRunStore implements this; callers must not open a second raw connection.
   */
  snapshotInto(destPath: string): Promise<{ userVersion: number }>;
  getRunBySubmission(owner: OwnerScope, key: string): Promise<RunSubmissionRecord | null>;
  createRun(input: CreateRunInput): Promise<CreatedRun>;
  findRunByDispatchKey?(owner: OwnerScope, dispatchKey: string): Promise<CreatedRun | undefined>;
  updateRunStatus(owner: OwnerScope, runId: string, status: RunStatus): Promise<void>;
  /**
   * Conditional status update (CAS): sets `status` only when the row currently
   * has `expectedStatus`. Returns false when the run exists but status differs;
   * throws when the run is missing.
   */
  tryUpdateRunStatus(
    owner: OwnerScope,
    runId: string,
    status: RunStatus,
    expectedStatus: RunStatus,
  ): Promise<boolean>;
  /** Patch workspace-binding columns on an existing run (queued → materialize). */
  patchRunWorkspaceBinding(
    owner: OwnerScope,
    runId: string,
    patch: {
      checkoutRoot?: string;
      repository?: string;
      ref?: string;
      resolvedSha?: string;
      runBranch?: string;
    },
  ): Promise<void>;
  /** Append resolved config origin records (MCP / skill / verify). Dedupes by name+origin+path. */
  appendConfigOrigins(
    owner: OwnerScope,
    runId: string,
    origins: ConfigOriginRecord[],
  ): Promise<void>;
  setCancelReason(owner: OwnerScope, runId: string, reason: string): Promise<void>;
  /** Persist cached disk usage for `listRuns` (never measured inside listRuns). */
  setRunDiskUsage(
    owner: OwnerScope,
    runId: string,
    diskBytes: number,
    measuredAt: string,
  ): Promise<void>;
  /** Record that SLIM reclaim completed for this run (R18 idempotency gate). */
  setSlimmedAt(owner: OwnerScope, runId: string, slimmedAt: string): Promise<void>;
  /**
   * Expire every indexed artifact of a run. A missing run updates nothing.
   * Published rows are left alone. A second call does not change expired_at.
   */
  markIndexedArtifactsExpired(
    owner: OwnerScope,
    runId: string,
    reason: ArtifactExpiredReason,
    now: string,
  ): Promise<void>;
  /**
   * Before slim deletes oversized files, expire indexed rows whose contained
   * file is larger than maxBytes. Returns the keys marked in this call.
   * Files that are still present stay available.
   */
  markSlimmedIndexedArtifacts(owner: OwnerScope, runId: string, maxBytes: number, now: string): Promise<string[]>;
  /**
   * If slim did not remove the files, clear run_slimmed on keys from this
   * attempt whose files are still in the attempt artifacts directory.
   */
  restorePresentSlimmedIndexedArtifacts(owner: OwnerScope, runId: string, keys: readonly string[]): Promise<void>;
  /**
   * Mark up to `limit` available indexed artifacts whose contained file is
   * missing, or whose run row is gone. Resumes after the previous batch and
   * wraps to the first key after the end. Default batch is
   * INDEXED_ARTIFACT_REPAIR_BATCH. A missing run row is run_deleted; a
   * finished run with no file is file_missing. Running runs are left alone.
   */
  repairMissingIndexedArtifacts(owner: OwnerScope, now: string, limit?: number): Promise<void>;
  /** Hard-delete every run-scoped row. Throws `Run not found: …` when missing. */
  deleteRun(owner: OwnerScope, runId: string): Promise<void>;
  readRunMeta(owner: OwnerScope, runId: string): Promise<RunMeta>;
  /**
   * The owner that started the run, or undefined when there is no such run. Only for Host code that holds
   * a run id and nothing else: sweeps of browser sessions and profile locks, and the request guard that
   * answers another owner's run as "not found" before a route's own checks.
   */
  readRunOwnerAllOwners(runId: string): Promise<OwnerScope | undefined>;
  /** Stored `runs.origin`, including `ui` / `cli` / `mcp` omitted from run meta. */
  readRunOrigin(owner: OwnerScope, runId: string): Promise<string | null>;
  /** The few run fields other domains key on, or undefined when the run is gone. Eval runs included. */
  readRunIdentity(owner: OwnerScope, runId: string): Promise<RunIdentity | undefined>;
  readTaskYaml(owner: OwnerScope, runId: string): Promise<string>;
  readPipelineBody(owner: OwnerScope, runId: string): Promise<string | null>;
  /**
   * Atomic replace of the `run_manifest` JSON blob (build → redact → write).
   * Pass `null` to clear.
   */
  updateRunManifest(owner: OwnerScope, runId: string, manifest: unknown): Promise<void>;
  /** Opaque run workspace root for agents and artifact tools. */
  getWorkspaceDir(runId: string): string;
  ensureStageWorkspace(owner: OwnerScope, runId: string, stageId: string): Promise<void>;
  ensureAttemptWorkspace(
    owner: OwnerScope,
    runId: string,
    stageId: string,
    attempt: number,
  ): Promise<void>;
  createStageExecution(owner: OwnerScope, runId: string, stageId: string): Promise<StageExecution>;
  listStageExecutions(owner: OwnerScope, runId: string, stageId: string): Promise<StageExecution[]>;
  getLatestStageExecution(
    owner: OwnerScope,
    runId: string,
    stageId: string,
  ): Promise<StageExecution | null>;
  countStageAttempts(owner: OwnerScope, runId: string, stageId: string): Promise<number>;
  getStageExecution(
    owner: OwnerScope,
    runId: string,
    stageId: string,
    attempt: number,
  ): Promise<StageExecution>;
  /** Latest attempt rows whose status is `interrupted` (targeted scan; not listRuns). */
  listInterruptedStageExecutions(owner: OwnerScope): Promise<StageExecution[]>;
  /** `listInterruptedStageExecutions` for every owner, for the Host-start sweep. */
  listInterruptedStageExecutionsAllOwners(): Promise<OwnedRow<StageExecution>[]>;
  updateStageExecution(
    owner: OwnerScope,
    runId: string,
    stageId: string,
    attempt: number,
    patch: StageExecutionPatch,
  ): Promise<void>;
  /** Create or update evidence for one check in a stage execution attempt. */
  upsertVerificationCheckResult(
    owner: OwnerScope,
    runId: string,
    stageId: string,
    result: VerificationCheckResultPatch,
    options?: { attempt?: number },
  ): Promise<void>;
  /**
   * List verification evidence in write order. Without an attempt, returns all
   * attempts for the stage; callers may pass an attempt to inspect one retry.
   */
  listVerificationCheckResults(
    owner: OwnerScope,
    runId: string,
    stageId: string,
    attempt?: number,
  ): Promise<VerificationCheckResult[]>;
  writeEnvelope(
    owner: OwnerScope,
    runId: string,
    stageId: string,
    envelope: StageEnvelope,
    options?: { attempt?: number },
  ): Promise<void>;
  readEnvelope(
    owner: OwnerScope,
    runId: string,
    stageId: string,
    attempt?: number,
  ): Promise<StageEnvelope>;
  appendStageEvent(
    owner: OwnerScope,
    runId: string,
    stageId: string,
    event: StageLogLine,
    options?: { attempt?: number },
  ): Promise<void>;
  listStageEvents(
    owner: OwnerScope,
    runId: string,
    stageId: string,
    attempt?: number,
  ): Promise<StageLogEvent[]>;
  /** This owner's runs. */
  listRuns(owner: OwnerScope, filter?: ListRunsFilter): Promise<RunSummary[]>;
  /** `listRuns` for every owner, for Host-wide sweeps (recovery at Host start, retention, backup). */
  listRunsAllOwners(filter?: ListRunsFilter): Promise<OwnedRow<RunSummary>[]>;
  /** Status, pipeline and created_at only. No stages. Eval-origin runs are omitted. */
  listRunStatRows(owner: OwnerScope, filter: ListRunStatsFilter): Promise<RunStatRow[]>;
  /** One light row per run created at or after `since` (ISO), newest first, with summed stage cost. No stages are loaded. */
  listRunOverviewRows(owner: OwnerScope, since: string): Promise<OverviewRunRow[]>;
  /** Idempotent upsert; returns the realpath/resolve-normalized absolute key. */
  ensureProject(owner: OwnerScope, absPath: string): Promise<string>;
  /**
   * Removes this owner's registration of a root, as `ensureProject` returned it or as listed; the folder need not
   * still exist. Only the registration stored under exactly that path is removed when there is one, else every one
   * whose folder resolves to the same place (`registrationsToRemove`). Other owners' registrations stay. True when a
   * registration was removed.
   */
  removeProject(owner: OwnerScope, absPath: string): Promise<boolean>;
  /** Absolute roots this owner registered. */
  listRegisteredProjects(owner: OwnerScope): Promise<string[]>;
  /** `listRegisteredProjects` for every owner, for Host-wide work (agent schedules, public web chat). Sorted by owner, then root. */
  listRegisteredProjectsAllOwners(): Promise<OwnedRow<string>[]>;
  /** Idempotent create-or-update of a trigger's catalog registration. */
  upsertTrigger(owner: OwnerScope, input: UpsertTriggerInput): Promise<TriggerRecord>;
  getTrigger(owner: OwnerScope, id: string): Promise<TriggerRecord | null>;
  listTriggers(owner: OwnerScope): Promise<TriggerRecord[]>;
  /** Record a fire: stamps last_fired_at/last_run_id and appends trigger_fires. Throws if the trigger is missing. */
  recordTriggerFired(owner: OwnerScope, id: string, runId: string): Promise<void>;
  /** Record a fire that started no run, such as one whose revision or channel is not stored. */
  recordTriggerFireFailed(owner: OwnerScope, id: string, failure: { code: string; message: string }): Promise<void>;
  /** Newest first. */
  listTriggerFires(owner: OwnerScope, triggerId: string, limit: number): Promise<TriggerFireRecord[]>;
  /** Persist the next computed fire time for a schedule-kind trigger. Throws if the trigger is missing. */
  setTriggerNextRun(owner: OwnerScope, id: string, nextRunAt: string): Promise<void>;
  /** Read a single adapter-owned state value for a trigger, or null if unset. */
  getTriggerAdapterState(owner: OwnerScope, triggerId: string, key: string): Promise<string | null>;
  getTriggerAdapterStateMeta(
    owner: OwnerScope,
    triggerId: string,
    key: string,
  ): Promise<{ value: string; updated_at: string } | null>;
  /** Upsert a single adapter-owned state value for a trigger. */
  setTriggerAdapterState(owner: OwnerScope, triggerId: string, key: string, value: string): Promise<void>;
  readRun(owner: OwnerScope, runId: string): Promise<RunDetail>;
  updatePipelineDag(owner: OwnerScope, runId: string, dag: RunPipelineDagSnapshot): Promise<void>;
  createFeedbackLoop(
    owner: OwnerScope,
    runId: string,
    input: CreateFeedbackLoopInput,
  ): Promise<FeedbackLoopRecord>;
  getFeedbackLoop(owner: OwnerScope, runId: string, loopId: string): Promise<FeedbackLoopRecord>;
  listFeedbackLoops(owner: OwnerScope, runId: string): Promise<FeedbackLoopRecord[]>;
  /**
   * Patch a feedback loop. When `expectedState` is set, the update is conditional
   * (CAS): returns false if the row exists but state does not match.
   * Throws if the loop is missing.
   */
  updateFeedbackLoop(
    owner: OwnerScope,
    runId: string,
    loopId: string,
    patch: FeedbackLoopPatch,
    options?: { expectedState?: FeedbackLoopState },
  ): Promise<boolean>;
  createFeedbackReplay(
    owner: OwnerScope,
    runId: string,
    input: CreateFeedbackReplayInput,
  ): Promise<FeedbackReplayRecord>;
  getFeedbackReplay(owner: OwnerScope, runId: string, replayId: string): Promise<FeedbackReplayRecord>;
  listFeedbackReplays(owner: OwnerScope, runId: string, loopId: string): Promise<FeedbackReplayRecord[]>;
  updateFeedbackReplay(
    owner: OwnerScope,
    runId: string,
    replayId: string,
    patch: FeedbackReplayPatch,
  ): Promise<void>;
  createFeedbackReplayStagePass(
    owner: OwnerScope,
    runId: string,
    input: CreateFeedbackReplayStagePassInput,
  ): Promise<FeedbackReplayStagePassRecord>;
  listFeedbackReplayStagePasses(
    owner: OwnerScope,
    runId: string,
    replayId: string,
  ): Promise<FeedbackReplayStagePassRecord[]>;
  updateFeedbackReplayStagePass(
    owner: OwnerScope,
    runId: string,
    replayId: string,
    stageId: string,
    patch: FeedbackReplayStagePassPatch,
  ): Promise<void>;
  createForkGeneration(
    owner: OwnerScope,
    runId: string,
    input: CreateForkGenerationInput,
  ): Promise<ForkGenerationRecord>;
  listForkGenerations(
    owner: OwnerScope,
    runId: string,
    options?: { replayId?: string; forkParentStageId?: string },
  ): Promise<ForkGenerationRecord[]>;
  updateForkGeneration(
    owner: OwnerScope,
    runId: string,
    generationId: string,
    patch: ForkGenerationPatch,
  ): Promise<void>;
}

export function stageStatusFromEvents(
  events: StageLogEvent[],
): StageSnapshot["status"] {
  let status: StageSnapshot["status"] = "pending";
  for (const ev of events) {
    if (ev.event === "started" || ev.event === "resumed") status = "running";
    if (ev.event === "waiting_for_input") status = "waiting_for_input";
    if (ev.event === "interrupted") status = "interrupted";
    if (ev.event === "succeeded") status = "succeeded";
    if (ev.event === "failed") status = "failed";
    if (ev.event === "skipped") status = "skipped";
    if (ev.event === "reopened") status = "pending";
  }
  return status;
}

function definitionIdForStage(
  dag: Pick<RunPipelineDagSnapshot, "nodes">,
  stageId: string,
  snapshotsById: Map<string, StageSnapshot>,
): string {
  const snap = snapshotsById.get(stageId);
  if (snap?.definition_id) return snap.definition_id;
  const node = dag.nodes.find((n) => n.id === stageId);
  return node?.definition_id ?? stageId;
}

function failureAcceptedByJoin(
  dag: Pick<RunPipelineDagSnapshot, "nodes">,
  failedId: string,
  snapshotsById: Map<string, StageSnapshot>,
): boolean {
  const defId = definitionIdForStage(dag, failedId, snapshotsById);
  for (const node of dag.nodes) {
    const edge = predecessorEdges(node).find(
      (item) => item.id === failedId || item.id === defId,
    );
    if (!edge?.on.includes("failed")) continue;
    const join = snapshotsById.get(node.id);
    if (join && join.status !== "skipped") return true;
  }
  return false;
}

export function findUnhandledFailedStage(
  stages: StageSnapshot[],
  dag?: Pick<RunPipelineDagSnapshot, "nodes"> | null,
): StageSnapshot | undefined {
  const byId = new Map(stages.map((s) => [s.stage_id, s]));
  return stages.find((stage) => {
    if (stage.status !== "failed") return false;
    if (!dag) return true;
    return !failureAcceptedByJoin(dag, stage.stage_id, byId);
  });
}

function stageResolvedForSuccess(
  stage: StageSnapshot,
  dag: Pick<RunPipelineDagSnapshot, "nodes"> | null | undefined,
  byId: Map<string, StageSnapshot>,
): boolean {
  if (stage.status === "succeeded" || stage.status === "skipped") return true;
  if (stage.status === "failed" && dag) {
    return failureAcceptedByJoin(dag, stage.stage_id, byId);
  }
  return false;
}

const OPERATOR_TERMINAL_STATUSES = new Set<RunStatus>(["cancelled", "queued"]);

export function deriveStatusFromStages(
  stages: StageSnapshot[],
  dag?: Pick<RunPipelineDagSnapshot, "nodes"> | null,
  currentStatus?: RunStatus,
): RunStatus {
  if (currentStatus !== undefined && OPERATOR_TERMINAL_STATUSES.has(currentStatus)) {
    return currentStatus;
  }
  if (stages.length === 0) return "created";
  if (findUnhandledFailedStage(stages, dag)) return "failed";
  const byId = new Map(stages.map((s) => [s.stage_id, s]));
  if (stages.every((s) => stageResolvedForSuccess(s, dag, byId))) {
    return "succeeded";
  }
  if (
    stages.some(
      (s) =>
        s.status === "running" ||
        s.status === "waiting_for_input" ||
        s.status === "interrupted" ||
        s.status === "succeeded",
    )
  ) {
    return "running";
  }
  return "created";
}
