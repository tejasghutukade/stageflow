import type { ProviderErrorDetail } from "../../../src/types/providerError.ts";
import type { OperatorActor } from "../../../src/types/operatorActor.ts";
export type RunStatus =
  | "created"
  | "queued"
  | "running"
  | "succeeded"
  | "failed"
  | "cancelled";

export type StageLogEvent = {
  event: string;
  at?: string;
  reason?: string;
  toolName?: string;
  toolCallId?: string;
  argsPreview?: string;
  resultPreview?: string;
  textPreview?: string;
  isError?: boolean;
  role?: string;
  text?: string;
  provider_error?: ProviderErrorDetail;
  authored?: string;
  resolved?: string;
  [key: string]: unknown;
};

export type CompactStage = {
  id: string;
  status: StageSnapshot["status"];
  attempt_count: number;
  cost_usd?: number;
};

export type StageGateKind =
  | "free_text"
  | "confirm"
  | "multi_question"
  | "artifact_backed";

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

export type FeedbackLoopConfig = {
  target: string;
  max_replays: number;
  on_max_replays: "require_continue" | "wait_for_human";
  replay_session: "resume" | "new_session";
};

export type FeedbackLoopState =
  | "active"
  | "waiting_for_human"
  | "continued"
  | "abandoned"
  | "completed";

export type FeedbackReplayStatus =
  | "scheduled"
  | "active"
  | "waiting_for_human"
  | "completed"
  | "failed"
  | "superseded";

export type FeedbackReplayStagePassStatus =
  | "pending"
  | "running"
  | "waiting"
  | "succeeded"
  | "failed"
  | "superseded";

export type ForkGenerationStatus = "active" | "completed" | "superseded";

export type DeferredFeedbackSendBack = {
  target: string;
  feedback_envelope: StageEnvelopeView;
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
  replay_number: number;
  max_replays: number;
  replay_session: FeedbackLoopConfig["replay_session"];
  route_stage_ids: string[];
  feedback_envelope: StageEnvelopeView;
  status: FeedbackReplayStatus;
  created_at: string;
  updated_at: string;
};

export type FeedbackReplayStagePassRecord = {
  run_id: string;
  replay_id: string;
  stage_id: string;
  stage_attempt: number;
  session_origin_attempt?: number;
  session_mode: FeedbackLoopConfig["replay_session"];
  status: FeedbackReplayStagePassStatus;
  started_at?: string;
  finished_at?: string;
  emitted_envelope?: StageEnvelopeView;
};

export type ForkGenerationRecord = {
  run_id: string;
  generation_id: string;
  replay_id?: string;
  fork_parent_stage_id: string;
  generation_number: number;
  clone_stage_ids: string[];
  status: ForkGenerationStatus;
  created_at: string;
  updated_at: string;
};

export type FeedbackLoopHistory = {
  loop: FeedbackLoopRecord;
  replays: Array<{
    replay: FeedbackReplayRecord;
    stage_passes: FeedbackReplayStagePassRecord[];
    fork_generations: ForkGenerationRecord[];
  }>;
  fork_generations: ForkGenerationRecord[];
};

export type FeedbackLoopDecisionKind = "extend" | "continue" | "abandon";

export type FeedbackDecisionResult =
  | {
      ok: true;
      effect: "extended" | "continued" | "abandoned";
      loopId: string;
    }
  | { ok: false; error: string; status?: number };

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
  status: RunStatus;
  created_at: string;
  updated_at?: string;
  binding?: RunBindingCompact;
  stages: CompactStage[];
  waiting_stage_id?: string;
  waiting_stage_ids?: string[];
  waiting_summary?: string;
  waiting_kind?: PendingPrompt["kind"] | "feedback_loop_decision";
  waiting_prompt_id?: string;
  waiting_artifacts?: string[];
  waiting_questions?: string[];
  failed_stage_id?: string;
  failed_reason?: string;
  failed_provider_error?: ProviderErrorDetail;
  failed_by?: OperatorActor & { at?: string };
  active_feedback_loop?: FeedbackLoopRecord;
  total_cost_usd?: number;
  /** Every token the stages' usage counts (input, output, cache read, cache write); omitted when no stage reported usage. */
  total_tokens?: number;
  cancel_reason?: string;
  finished_at?: string;
  slimmed_at?: string;
  disk_bytes?: number;
  disk_measured_at?: string;
};

export type StageEnvelopeView = {
  status: string;
  summary: string;
  artifacts: string[];
  notes?: string;
  payload?: Record<string, unknown>;
  stage_id?: string;
  fork_choice?: string[];
  feedback_loop?:
    | { action: "continue" }
    | { action: "send_back"; target: string };
};

export type Decision = "accept" | "reject";

export type SubQuestionKind = "free_text" | "confirm";

export type MultiQuestionItem = {
  kind: SubQuestionKind;
  message: string;
  id: string;
};

/** `live_view.url` is an http(s) URL or a root-relative path such as `/api/runs/<id>/stages/<id>/live-view`. */
export type GateHandoff =
  | { kind: "local_window"; window?: "own_browser" }
  | { kind: "live_view"; url: string };

export type PendingPrompt = (
  | { kind: "free_text"; message: string; id: string }
  | { kind: "confirm"; message: string; id: string }
  | {
      kind: "multi_question";
      id: string;
      questions: MultiQuestionItem[];
    }
  | {
      kind: "artifact_backed";
      message: string;
      artifacts: string[];
      id: string;
    }
) & {
  /** Set by the Host for stages with a browser; older gates omit these. */
  handoff?: GateHandoff;
  site?: string;
  profile?: string;
};

export type FreeTextOrConfirmPayload =
  | { kind: "free_text"; text: string }
  | { kind: "confirm"; decision: Decision; text?: string };

export type StageAnswer =
  | { promptId: string; kind: "free_text"; text: string }
  | {
      promptId: string;
      kind: "confirm";
      decision: Decision;
      text?: string;
    }
  | {
      promptId: string;
      kind: "artifact_backed";
      decision: Decision;
      text?: string;
    }
  | {
      promptId: string;
      kind: "multi_question";
      answers: Record<string, FreeTextOrConfirmPayload>;
    };

export type StageSnapshot = {
  stage_id: string;
  status:
    | "pending"
    | "running"
    | "waiting_for_input"
    | "interrupted"
    | "succeeded"
    | "failed"
    | "skipped";
  events: StageLogEvent[];
  envelope: StageEnvelopeView | null;
  artifacts: string[];
  /** Artifacts this stage published to the Artifacts page (not envelope files). */
  published_artifacts?: { key: string; version: number; kind: string; title: string }[];
  last_at?: string;
  pending_prompt?: PendingPrompt;
  attempt_count: number;
  cost_usd?: number;
  usage?: {
    costUsd: number;
    models: Record<
      string,
      {
        inputTokens: number;
        outputTokens: number;
        cacheReadInputTokens: number;
        cacheCreationInputTokens: number;
        costUsd: number;
      }
    >;
  };
};

export type VerificationCheckStatus =
  | "pending"
  | "running"
  | "passed"
  | "failed"
  | "skipped";

export type CompletionCheckType =
  | "command"
  | "artifact"
  | "checklist"
  | "payload_schema"
  | "gate"
  | "checkout_changes"
  | "browser_login";

export type VerificationCheckResult = {
  run_id: string;
  stage_id: string;
  attempt: number;
  check_id: string;
  check_type: CompletionCheckType;
  status: VerificationCheckStatus;
  started_at?: string;
  finished_at?: string;
  evidence?: Record<string, unknown>;
};

export type StageVerificationAttempt = {
  attempt: number;
  status: StageSnapshot["status"];
  verification_outcome: "not_run" | "passed" | "failed" | "error";
  started_at?: string;
  finished_at?: string;
  checks: VerificationCheckResult[];
};

export type StageVerificationHistory = {
  run_id: string;
  stage_id: string;
  attempts: StageVerificationAttempt[];
  manual_recovery?: {
    status: "available" | "stopped";
    failed_attempt: number;
  };
};

export type RunCatalogFileDiskStatus = "unchanged" | "modified" | "missing" | "unchecked";

export type RunCatalogSnapshotFile = {
  path: string;
  content: string;
  sha256: string;
  disk_status: RunCatalogFileDiskStatus;
};

export type RunCatalogSnapshot = {
  run_id: string;
  kind: "revision" | "inline";
  catalog_revision: string | null;
  entry: string | null;
  files: RunCatalogSnapshotFile[];
  save_available: boolean;
  default_save_paths?: { pipeline_path: string; task_path: string };
};

export type SaveRunCatalogResult = {
  project_root: string;
  warnings: string[];
  pipeline_path: string;
  task_path: string;
  pipeline: { path: string };
  task: { path: string };
};

export type RunDetail = Omit<RunSummary, "stages" | "binding"> & {
  binding?: RunBindingDetail;
  task_yaml: string;
  /** Pinned catalog revision hash; null for inline pipelines and runs from before revisions. */
  catalog_revision?: string | null;
  stages: StageSnapshot[];
  pipeline_track: PipelineTrackProjection;
  feedback_loops: FeedbackLoopHistory[];
  config_origins?: Array<{
    name: string;
    origin: "catalog" | "inline" | "workspace" | "seeded";
    path?: string;
  }>;
};

export type TaskListing = {
  path: string;
  id: string;
  goal: string;
  project_root?: string;
};

export type TaskCheckoutDescriptor = string | { branch?: string; base?: string };

export type TaskDetailFile = {
  path: string;
  id: string;
  goal: string;
  context?: string;
  constraints?: string;
  checkout?: TaskCheckoutDescriptor;
  repository?: string;
  ref?: string;
  run_branch_template?: string;
  git_identity?: { name?: string; email?: string };
  input?: Record<string, unknown>;
};

export type CreateTaskInput = {
  directory: string;
  id: string;
  goal: string;
  context?: string;
  constraints?: string;
  checkout?: string;
  repository?: string;
  ref?: string;
  project_root?: string;
};

export type UpdateTaskBody = {
  goal: string;
  context?: string | null;
  constraints?: string | null;
  checkout?: string | null;
  repository?: string | null;
  ref?: string | null;
  directory?: string;
  id?: string;
  project_root?: string;
};

export type ImportTaskFromIssueInput = {
  repo: string;
  number: number;
  directory: string;
  project_root?: string;
};

export type TaskWriteResult =
  | { ok: true; task: TaskDetailFile }
  | { ok: false; status: number; error: string };

export type PipelineStageListing = {
  id: string;
  gate_kinds?: StageGateKind[];
  uses_path?: string;
  inline?: boolean;
  model?: string;
  skill?: string;
};

export type PipelineListing = {
  path: string;
  id: string;
  stages: PipelineStageListing[];
  project_root?: string;
};

export type ValidStageListing = {
  path: string;
  id: string;
  used_by_pipeline_ids: string[];
  gate_kinds?: StageGateKind[];
};

export type BrokenStageListing = {
  path: string;
  error: string;
  id?: string;
  model?: string;
  gate_kinds?: StageGateKind[];
};

export type StageListing = ValidStageListing | BrokenStageListing;

export type SkillScope = "user" | "project" | "temporary";

export type SkillListing = {
  name: string;
  description: string;
  filePath: string;
  baseDir: string;
  scope: SkillScope;
  source: string;
  disableModelInvocation: boolean;
};

export type SkillDiagnostic = {
  message: string;
  path?: string;
};

export type PackageScope = "user" | "project";

export type ExtensionFileScope = "user" | "project" | "temporary";

export type PackageListing = {
  source: string;
  scope: PackageScope;
  filtered: boolean;
  installedPath?: string;
};

export type ExtensionFileListing = {
  name: string;
  path: string;
  scope: ExtensionFileScope;
  source: string;
  origin: "package" | "top-level";
  baseDir?: string;
  enabled: boolean;
};

export type CreateStageInput = {
  pipeline_directory: string;
  filename: string;
  id: string;
  system_prompt: string;
  model?: string;
  gate_kinds?: StageGateKind[];
  skill?: string;
};

export type CreatedStageListing = {
  path: string;
  id: string;
  gate_kinds?: StageGateKind[];
};

export type CreateStageResult =
  | { ok: true; stage: CreatedStageListing }
  | { ok: false; status: number; error: string };

export type SkillInstallInput = {
  command: string;
  runDoctor?: boolean;
};

export type SkillInstallOk = {
  skillName: string;
  destPath: string;
  message: string;
  doctorAvailable?: boolean;
  doctorScript?: string;
};

export type SkillInstallResult =
  | ({ ok: true } & SkillInstallOk)
  | { ok: false; status?: number; error: string };

export type ValidationFinding = {
  severity: "error" | "warning";
  code: string;
  path: string;
  message: string;
  category: string;
  pipelineId?: string;
  stageId?: string;
  line?: number;
  column?: number;
};

export type DraftValidationResult = {
  scope: "full" | "pipeline" | "task" | "stage";
  ok: boolean;
  summary: { errors: number; warnings: number };
  findings: ValidationFinding[];
};

export type CatalogValidationResult = DraftValidationResult;

export type CatalogRootKind = "registered" | "seeded" | "workspace";

export type CatalogRoot = {
  project_root: string;
  kind: CatalogRootKind;
  label: string;
  read_only: boolean;
  available: boolean;
  unavailable_reason?: string;
};

export type CatalogRootsResult = {
  roots: CatalogRoot[];
};

export type CatalogFileResult = {
  path: string;
  content: string;
  /** Hash of the file as read; send it back as base_hash so a save refuses a file changed on disk. */
  hash?: string;
};

export type DraftPackagePayload = {
  pipeline: {
    id: string;
    stages: Array<Record<string, unknown>>;
    agent?: unknown;
    model?: unknown;
    schemas?: unknown;
    requires?: unknown;
    channels?: unknown;
    memories?: unknown;
  };
  stages?: Array<{ path: string; body: Record<string, unknown> }>;
  task?: { filename: string; body: Record<string, unknown> };
};

/** Content hashes of package files, keyed by project-relative path. */
export type DraftFileHashes = {
  files: Record<string, string>;
};

export type CreateDraftPackageInput = {
  directory: string;
  draft: DraftPackagePayload;
  pipelineFilename?: string;
  project_root?: string;
  allowInvalid?: boolean;
};

export type CreateDraftPackageResult =
  | {
      ok: true;
      pipeline: PipelineListing;
      pipelinePath: string;
      stagePaths: string[];
      project_root?: string;
      catalog_root_path?: string;
      root_kind?: CatalogRootKind;
      read_only?: boolean;
      taskPath?: string;
      fileHashes?: DraftFileHashes;
    }
  | {
      ok: false;
      status: number;
      error: string;
      code?: string;
      fileHashes?: DraftFileHashes;
      findings?: ValidationFinding[];
    };

export type OverwriteDraftPackageInput = CreateDraftPackageInput & {
  /** Hashes from the last open or save. A mismatch refuses the overwrite. */
  baseHashes?: DraftFileHashes;
};
export type OverwriteDraftPackageResult = CreateDraftPackageResult;

export type PlanDraftPackageInput = {
  directory: string;
  draft: DraftPackagePayload;
  pipelineFilename?: string;
  project_root?: string;
  mode?: "create" | "overwrite";
};

export type DraftPlanFile = {
  path: string;
  kind: "pipeline" | "stage" | "task";
  action: "new" | "overwrite" | "unchanged";
  added: number;
  removed: number;
};

export type DraftPlanResult = {
  pipelinePath: string;
  directory: string;
  files: DraftPlanFile[];
  pipelineIdTaken: boolean;
};

export type PlanDraftPackageResult =
  | ({ ok: true } & DraftPlanResult)
  | { ok: false; status: number; error: string };

export type OpenDraftPackageInput = {
  path: string;
  task?: string;
  project_root?: string;
};

export type OpenDraftPackageResult =
  | {
      ok: true;
      draft: DraftPackagePayload;
      destination: { directory: string; pipelineFilename: string };
      pipelinePath: string;
      project_root?: string;
      root_kind?: CatalogRootKind;
      read_only?: boolean;
      taskPath?: string;
      fileHashes?: DraftFileHashes;
      hasInclude?: boolean;
    }
  | {
      ok: false;
      status: number;
      error: string;
    };

export type AttachTaskInput = {
  task: string;
  project_root?: string;
};

export type AttachTaskResult =
  | {
      ok: true;
      task: { filename: string; body: Record<string, unknown> };
      taskPath: string;
    }
  | {
      ok: false;
      status: number;
      error: string;
    };

export type WorkshopAutosavePayload = {
  version: 1;
  key: string;
  updatedAt: string;
  draft: DraftPackagePayload;
  messages: Array<{
    id: string;
    role: "assistant" | "user" | "system";
    text: string;
    artifacts?: unknown;
  }>;
  autoApply: boolean;
  sessionModelOverride?: string | null;
  destination?: {
    directory: string;
    pipelineFilename?: string;
  } | null;
  savedPath?: string | null;
  savedTaskPath?: string | null;
  diskFingerprints?: Record<string, string>;
  projectRoot?: string | null;
};

export type GetWorkshopAutosaveResult =
  | { ok: true; key: string; autosave: WorkshopAutosavePayload | null }
  | { ok: false; status: number; error: string };

export type PutWorkshopAutosaveResult =
  | { ok: true; autosave: WorkshopAutosavePayload }
  | { ok: false; status: number; error: string };

export type ClearWorkshopAutosaveResult =
  | { ok: true; key: string; cleared: boolean }
  | { ok: false; status: number; error: string };

export type WorkshopDiskChangeInput = {
  pipelinePath: string;
  draft: DraftPackagePayload;
  taskPath?: string | null;
  baseline?: Record<string, string> | null;
  project_root?: string;
};

export type WorkshopDiskChangeResult =
  | {
      ok: true;
      fingerprints: Record<string, string>;
      changed: boolean;
      changedPaths: string[];
    }
  | { ok: false; status: number; error: string };

export type WorkshopChatProposalPayload = {
  id: string;
  summary: string;
  nextDraft: DraftPackagePayload;
  baseDraft: DraftPackagePayload;
  baseFingerprint: string;
  artifacts: Array<{
    path: string;
    kind: "added" | "removed" | "modified";
    before?: string;
    after?: string;
  }>;
  affectedStageIds: string[];
};

export type WorkshopChatWireEvent =
  | { type: "message"; role: "assistant" | "user" | "system"; text: string }
  /** Mutation receipt for Accept/Reject UX (draft already mutated). */
  | {
      type: "proposal";
      proposal: WorkshopChatProposalPayload;
    }
  | { type: "tool_result"; name: string; result: unknown }
  | { type: "validation"; result: unknown }
  | { type: "error"; message: string };

export type WorkshopChatTurnPayload = {
  sessionId: string;
  events: WorkshopChatWireEvent[];
  draft: DraftPackagePayload;
  pending: WorkshopChatProposalPayload | null;
  autoApply: boolean;
  model: string;
  buildId?: string | null;
};

export type WorkshopChatAttachment = {
  name: string;
  mediaType: string;
  size: number;
  content: string;
};

export type WorkshopChatTurnInput = {
  sessionId: string;
  message: string;
  draft: DraftPackagePayload;
  autoApply?: boolean;
  model?: string | null;
  stream?: boolean;
  attachments?: WorkshopChatAttachment[];
  context?: { docs?: boolean };
  project_root?: string;
};

export type WorkshopChatTurnResult =
  | ({ ok: true } & WorkshopChatTurnPayload)
  | { ok: false; status: number; error: string };

export type WorkshopToolCallUpdate = {
  id: string;
  name: string;
  status: "running" | "complete" | "error";
  target?: string;
  errorMessage?: string;
  draft?: DraftPackagePayload;
  buildId?: string;
};

export type WorkshopPointerChangeFrame = {
  type: "pointer-change";
  buildId: string;
  draft: DraftPackagePayload;
};

export type WorkshopChatStreamFrame =
  | { type: "delta"; text: string }
  | ({ type: "activity" } & WorkshopToolCallUpdate)
  | WorkshopPointerChangeFrame
  | { type: "event"; event: WorkshopChatWireEvent }
  | ({ type: "done" } & WorkshopChatTurnPayload);

export type WorkshopSessionAttachment = {
  name: string;
  size: number;
  mediaType: string;
};

export type WorkshopSessionMutationSnapshot = {
  id: string;
  summary: string;
  affectedStageIds: string[];
  artifacts: WorkshopChatProposalPayload["artifacts"];
  status: "accepted" | "rejected";
  autoApplied?: boolean;
  baseDraft?: DraftPackagePayload;
  nextDraft?: DraftPackagePayload;
  baseFingerprint?: string;
};

export type WorkshopSessionMessage = {
  id: string;
  role: "assistant" | "user" | "system";
  text: string;
  createdAt: string;
  attachments?: WorkshopSessionAttachment[];
  mutations?: WorkshopSessionMutationSnapshot[];
};

export type WorkshopSessionRecord = {
  version: 1;
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  transcript: WorkshopSessionMessage[];
  piSessionId: string | null;
  activeBuildId?: string;
};

export type WorkshopSessionSummary = {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  activeBuildId?: string;
};

export type WorkshopBuildRecord = {
  version: 1;
  id: string;
  createdAt: string;
  updatedAt: string;
  draft: DraftPackagePayload;
  projectRoot: string | null;
  relativePath: string | null;
};

export type WorkshopPickerRow = {
  id: string | null;
  name: string;
  projectRoot: string | null;
  relativePath: string | null;
};

export type ListWorkshopPickerResult =
  | { ok: true; rows: WorkshopPickerRow[] }
  | { ok: false; status: number; error: string };

export type GetWorkshopBuildResult =
  | { ok: true; build: WorkshopBuildRecord }
  | { ok: false; status: number; error: string };

export type FocusWorkshopBuildResult =
  | { ok: true; build: WorkshopBuildRecord }
  | { ok: false; status: number; error: string };

export type UpdateWorkshopSessionActiveBuildResult =
  | { ok: true; session: WorkshopSessionRecord }
  | { ok: false; status: number; error: string };

export type ListWorkshopSessionsResult =
  | { ok: true; sessions: WorkshopSessionSummary[] }
  | { ok: false; status: number; error: string };

export type CreateWorkshopSessionResult =
  | { ok: true; session: WorkshopSessionRecord }
  | { ok: false; status: number; error: string };

export type GetWorkshopSessionResult =
  | { ok: true; session: WorkshopSessionRecord }
  | { ok: false; status: number; error: string; code?: string };

export type WorkshopSessionMutationResult =
  | {
      ok: true;
      sessionId: string;
      draft: DraftPackagePayload;
      pending: WorkshopChatProposalPayload | null;
    }
  | {
      ok: false;
      status: number;
      error: string;
      reason?: "none" | "id_mismatch" | "conflict";
      notice?: string;
      draft?: DraftPackagePayload;
      pending?: WorkshopChatProposalPayload | null;
      sessionId?: string;
    };

export type CapacityHealth = {
  ok: true;
  activeRunIds: string[];
  activeCount: number;
  maxConcurrent: number;
  slotsAvailable: number;
  queuedCount: number;
  /** Host config echo from `/api/health`, when the server includes it. */
  config?: {
    maxQueued?: number;
  };
  activeStageProcesses?: number;
  maxActiveStageProcesses?: number | null;
  disk?: {
    runs_bytes: number;
    worktrees_bytes: number;
    repos_bytes: number;
    state_db_bytes: number;
    a2a_artifacts_bytes: number;
    artifacts_bytes: number;
    published_artifact_count: number;
    indexed_artifact_count?: number;
    published_version_count: number;
    cache_bytes?: number;
    free_bytes: number;
  };
  sandbox_origin?: string | null;
  /** Loopback shell origins (`localhost` and `127.0.0.1`). Empty when the listener is off. */
  sandbox_origins?: string[];
};

export type CredentialSource = "sf_owned";

export type ProviderSummary = {
  id: string;
  name: string;
  supportsApiKey: boolean;
  supportsOauth: boolean;
  oauthLabel?: string;
};

export type ProviderAuthStatus = {
  providerId: string;
  configured: boolean;
  authKind?: "api_key" | "oauth" | "none";
  source?: string;
};

export type ProvidersListResult = {
  authShell: "pi";
  via: "pi";
  providers: ProviderSummary[];
};

export type ProvidersDetectResult = {
  credentialSource?: CredentialSource;
  provisional: boolean;
  source: CredentialSource;
  authConfigured?: boolean;
  cursorSdkReady?: boolean;
  cursorApiKeyConfigured?: boolean;
};

export type CredentialBindingView = {
  source: CredentialSource;
  provisional: boolean;
};

export type SettingsSnapshot = {
  maxConcurrent: number;
  credentialSource?: CredentialSource;
  binding: CredentialBindingView;
  workshopModel?: string;
  /** Model selected when Workshop opens. From stageflow.yaml `model`. */
  defaultModel?: string;
};

export type ProviderAuthMutationResult =
  | { ok: true; provider: ProviderAuthStatus }
  | { ok: false; status: number; error: string };

export type LoginSessionStatus =
  | "running"
  | "completed"
  | "failed"
  | "cancelled";

export type LoginSessionPendingPrompt = {
  type: "text" | "secret" | "select" | "manual_code";
  message: string;
  placeholder?: string;
  options?: readonly {
    id: string;
    label: string;
    description?: string;
  }[];
};

export type LoginSessionEvent =
  | { type: "info"; message: string; links?: readonly { url: string; label?: string }[] }
  | { type: "auth_url"; url: string; instructions?: string }
  | {
      type: "device_code";
      userCode: string;
      verificationUri: string;
      intervalSeconds?: number;
      expiresInSeconds?: number;
    }
  | { type: "progress"; message: string };

export type LoginSessionProjection = {
  id: string;
  providerId: string;
  authType: "oauth";
  status: LoginSessionStatus;
  events: LoginSessionEvent[];
  hosted?: boolean;
  pendingPrompt?: LoginSessionPendingPrompt;
  error?: { message: string };
  warning?: { message: string };
  provider?: ProviderAuthStatus;
};

export type LoginSessionMutationResult =
  | { ok: true; session: LoginSessionProjection }
  | { ok: false; status: number; error: string };

export type StartRunResult =
  | { ok: true; runId: string }
  | {
      ok: false;
      error: string;
      code?: "busy_capacity" | "busy_checkout" | string;
      activeRunIds?: string[];
      conflictingRunId?: string;
    };

export type RetryStageResult =
  | { ok: true; runId: string; stageId: string; attemptIndex: number }
  | {
      ok: false;
      error: string;
      code?:
        | "stage_not_failed"
        | "hitl_not_retriable"
        | "run_not_retryable"
        | "retry_in_progress"
        | "busy_capacity"
        | "busy_checkout"
        | string;
      activeCount?: number;
      maxConcurrent?: number;
      activeRunIds?: string[];
      conflictingRunId?: string;
      conflictingCheckout?: string;
    };

export type ProjectMcpCatalogTransport = "stdio" | "http";

/** `console` = saved from the UI under the Host's data dir; `project` = the project's .mcp.json. */
export type ProjectMcpOrigin = "project" | "console";

export type ProjectMcpCatalogEntry = {
  name: string;
  transport: ProjectMcpCatalogTransport;
  origin: ProjectMcpOrigin;
  /** Stored sign-in for a URL server. The console does not derive this. */
  authStatus?: McpOAuthStatus;
  /** Cached tool names from the list payload. */
  tools?: string[];
  /** Server-computed. True only for a console server whose stored status is authenticated. */
  usableByStages?: boolean;
  /** Tools that are new or changed and so off. */
  needsApproval?: number;
};

/** A server config as stored in .mcp.json. Secrets appear only as `${NAME}` placeholders. */
export type ProjectMcpServerConfig = {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  /** Only `sse` is ever stored; streamable HTTP is the default and falls back to SSE by itself. */
  httpTransport?: "sse";
  cwd?: string;
  /** A client registered with the provider. Other settings are kept as they are. */
  oauth?: false | ({ clientId?: string; clientSecret?: string } & Record<string, unknown>);
  includeTools?: string[];
  excludeTools?: string[];
  approveTools?: boolean | string[];
  exposeResources?: boolean;
};

export type McpOAuthStatus = "authenticated" | "expired" | "not_authenticated" | "reconnect_needed";

/** `message` says what is left for the person to do at the provider. */
export type McpSignOutResult = { name: string; status: McpOAuthStatus; message?: string };

export type ProjectMcpSaveResult = { name: string; secretsStored: string[] };

export type ProjectMcpImportResult = {
  added: string[];
  secretsStored: string[];
  errors: Array<{ name: string; error: string }>;
};

export type McpSecretsList = {
  /** Secrets with a stored value (values are never returned). */
  secrets: Array<{ name: string; usedBy: string[] }>;
  /** Every `${VAR}` a server references and whether a value is available. */
  needed: Array<{ name: string; usedBy: string[]; set: boolean }>;
};

export type ProjectMcpCatalogListStatus = "ok" | "missing_catalog" | "invalid_config";

export type ProjectMcpCatalogList = {
  status: ProjectMcpCatalogListStatus;
  servers: ProjectMcpCatalogEntry[];
  /** The public address to register with a provider, when the Host has one. */
  signInReturnAddress?: string;
};

export type ProjectMcpProbeStatus =
  | "connected"
  | "needs_auth"
  | "connect_failed"
  | "unresolved_var"
  | "invalid_config"
  | "missing_catalog"
  | "cancelled";

export type McpToolState = "allow" | "ask" | "off";

export type McpToolInfo = {
  name: string;
  description?: string;
  /** The server's own name for the tool. Absent until the server has listed to the Host. */
  tool?: string;
  state?: McpToolState;
  needsApproval?: "new" | "changed";
  heldByConfig?: boolean;
};

export type ProjectMcpProbeResult = {
  name: string;
  status: ProjectMcpProbeStatus;
  error?: string;
  /** Tools the server lists, set when the probe connected. */
  tools?: McpToolInfo[];
};

export type ProjectMcpRowStatus =
  | "not-yet-probed"
  | "probing"
  | ProjectMcpProbeStatus;

export type TriggerSchedule = {
  cron: string;
  timezone?: string;
};

export type EmailTriggerRule = {
  triggerId: string;
  version: number;
  activeAfter: string;
  enabled: boolean;
  accountId: string;
  folder: string;
  from?: string;
  subjectContains?: string;
  pipeline: string;
  revision?: string;
  channel?: string;
  task: { id: string; goal: string; context?: string; constraints?: string };
  includeBody: boolean;
  bodyLimit: number;
};

export type ConnectionListing = {
  id: string;
  channel: "Email";
  displayName: string;
  address: string;
  enabled: boolean;
  folders: string[];
};

export type ChannelHealth = {
  state: "ok" | "failed";
  checkedAt: string;
  error?: { code: string; retryable: boolean };
};

export type ChannelConnectionListing = {
  id: string;
  provider: string;
  displayName: string;
  enabled: boolean;
  identity?: string;
  credential?: string;
  secrets?: Record<string, "env" | "store">;
  health?: ChannelHealth;
};

export type ChannelProviderField = {
  key: string;
  label: string;
  hint?: string;
  placeholder?: string;
  target: "config" | "secret" | "credential";
  input: "text" | "password" | "select";
  required: boolean;
  options?: Array<{ value: string; label: string }>;
  defaultValue?: string;
};

export type ChannelProviderMeta = {
  id: string;
  label: string;
  blurb: string;
  icon: string;
  via?: string;
  experimental?: boolean;
  note?: string;
  fields: ChannelProviderField[];
  recipient: { label: string; placeholder: string; multiple: boolean; cc: boolean; template: boolean };
  envNames: string[];
  yamlExample: string;
  stageExample: string;
  ui: "interactive" | "image" | "link";
};

export type ChannelMeta = {
  providers: ChannelProviderMeta[];
  errors: Record<string, { reason: string; hint?: string }>;
};

export type ChannelConnectionsResult = {
  connections: ChannelConnectionListing[];
  error?: string;
  limits: { channelsPerStage: number };
};

export type TriggerEvent = {
  source: string;
  match?: Record<string, unknown>;
  config?: Record<string, unknown>;
};

export type TriggerAdapterStatus = {
  adapter: string;
  state: string;
  detail?: string;
  last_poll_at?: string;
  last_seen_at?: string;
  last_error?: string;
};

export type TriggerListItem = {
  id: string;
  project_root?: string;
  pipeline: string;
  task?: string;
  /** Stored pipeline revision hash every fire starts from. */
  revision?: string;
  /** Channel every fire resolves to a stored pipeline revision. */
  channel?: string;
  kind: "manual" | "schedule" | "event";
  schedule?: TriggerSchedule;
  event?: TriggerEvent;
  enabled: boolean;
  definition_ref: string;
  last_fired_at?: string;
  last_run_id?: string;
  next_run_at?: string;
  adapter_status?: TriggerAdapterStatus;
  secret_set?: boolean;
};

/** A fire that started no run has `run_id: null` and an error code. */
export type TriggerFireRecord = { fired_at: string; run_id: string | null; error_code?: string; error?: string };

export type SkillUsageEntry = {
  stage_ids: string[];
  pipeline_ids: string[];
};

export type SkillUsageIndex = {
  usages: Record<string, SkillUsageEntry>;
};

export type CreateTriggerInput = {
  directory: string;
  id: string;
  pipeline: string;
  task?: string;
  kind: "manual" | "schedule" | "event";
  schedule?: TriggerSchedule;
  event?: TriggerEvent;
  enabled?: boolean;
  project_root?: string;
  secret?: string;
};

export type CreateTriggerResult =
  | { ok: true; trigger: TriggerListItem }
  | { ok: false; status: number; error: string };

export type MemorySummary = { id: string; description: string; cardCount: number };

export type MemoryDetail = MemorySummary & { body: string };

export type MemoryCardList = { keys: string[] };

export type MemoryCardBody = { body: string };

export type OverviewRange = "24h" | "7d" | "30d";

export type OverviewTotals = {
  runs: number;
  succeeded: number;
  failed: number;
  cancelled: number;
  in_flight: number;
  finished: number;
  success_rate: number | null;
  cost_usd: number;
};

export type OverviewBucket = {
  start: string;
  succeeded: number;
  failed: number;
  cancelled: number;
};

export type OverviewPipeline = {
  pipeline_id: string;
  runs: number;
  succeeded: number;
  failed: number;
  cancelled: number;
  success_rate: number | null;
  median_duration_ms: number | null;
  cost_usd: number;
  last_run_at: string;
};

export type OverviewSummary = {
  range: OverviewRange;
  generated_at: string;
  since: string;
  totals: OverviewTotals;
  previous: OverviewTotals;
  buckets: OverviewBucket[];
  pipelines: OverviewPipeline[];
};

export * from "./evalTypes";


/** A saved browser login as the console shows it: sites, times and flags only, never a cookie or a folder. */
export type BrowserProfile = {
  name: string;
  scope: string;
  sites: string[];
  /** Where the login was made: the Host's own browser, or the operator's own Chrome. */
  login_where: "host_browser" | "own_chrome" | null;
  last_login_at: string | null;
  last_verified_at: string | null;
  last_used_at: string | null;
  /** Why this profile's stages use the operator's own Chrome, when they do. */
  pinned: { by: "learned" | "config"; reason: string; at: string | null } | null;
  in_use: { run_id: string; stage_id: string | null; live: boolean } | null;
  /** A stage has recorded how to check this login; Check now and Log in again need it. */
  can_check: boolean;
  /** Log in again is waiting for the operator. */
  logging_in: boolean;
};

export type BrowserLoginState = "logged_in" | "logged_out" | "unknown";
export type BrowserLoginCheckResult = { state: BrowserLoginState; site: string | null; profile: BrowserProfile };
export type BrowserLoginStart = { where: "own_chrome" | "host_window"; site: string | null; profile: BrowserProfile };
export type BrowserLoginFinish = { ok: boolean; state: BrowserLoginState; where: "host_browser" | "own_chrome"; profile: BrowserProfile };
