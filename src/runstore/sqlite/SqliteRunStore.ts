import Database from "better-sqlite3";
import { existsSync, statSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import type { StageEnvelope } from "../../types/envelope.js";
import type { StageUsage } from "../../types/usage.js";
import type { FeedbackLoopConfig, InlinePipelineDefinition } from "../../types/pipeline.js";
import type { StageLogLine } from "../../agent/activity.js";
import { derivePendingPrompt } from "../../hitl/qaTrail.js";
import {
  stageStatusFromEvents,
  type CreateFeedbackLoopInput,
  type CreateFeedbackReplayInput,
  type CreateFeedbackReplayStagePassInput,
  type CreateForkGenerationInput,
  type CreateRunInput,
  type CreatedRun,
  type FeedbackLoopPatch,
  type FunctionRouteRecord,
  type FeedbackLoopRecord,
  type FeedbackLoopState,
  type FeedbackReplayPatch,
  type FeedbackReplayRecord,
  type FeedbackReplayStagePassPatch,
  type FeedbackReplayStagePassRecord,
  type ForkGenerationPatch,
  type ForkGenerationRecord,
  type ListRunStatsFilter,
  type ListRunsFilter,
  type RunDetail,
  type RunMeta,
  type RunPipelineDagSnapshot,
  type RunStatRow,
  type RunStatus,
  type RunIdentity,
  type RunStore,
  type RunTerminalHook,
  type RunSummary,
  type StageExecution,
  type StageExecutionPatch,
  type StageLogEvent,
  type StageSnapshot,
  type TriggerRecord,
  type UpsertTriggerInput,
  type VerificationCheckResult,
  type VerificationCheckResultPatch,
  type ConfigOriginRecord,
  type TriggerFireRecord,
  type OwnedRow,
} from "../port.js";
import {
  projectFeedbackHistory,
  projectRunDetail,
  projectRunSummary,
  orderStageSnapshots,
  type FeedbackProjectionInput,
} from "../runProjection.js";
import { normalizeCatalogPath, normalizeProjectRoot, registrationsToRemove } from "../normalizeCatalogPath.js";
import { buildStageSnapshotFromStore } from "../stageSnapshot.js";
import { parsePipelineDagSnapshot } from "../pipelineDagSnapshot.js";
import { newRunId, runWorkspaceDir } from "../paths.js";
import {
  attemptAgentDir,
  attemptArtifactsDir,
  stageDir,
} from "../workspaceLayout.js";
import { importDiskRunsIfEmpty } from "./migrateFromDisk.js";
import { SqliteEvalStore } from "./evalStore.js";
import type { EvalStorePort } from "../../evals/storePort.js";
import type { FunctionStorePort } from "../../functions/storePort.js";
import { SqliteFunctionStore } from "./functionStore.js";
import type { A2aStorePort } from "../../a2a/storePort.js";
import { SqliteA2aStore } from "./a2aStore.js";
import {
  applyPendingMigrations,
  assertSchemaVersion,
} from "./migrations/index.js";
import { StoreSchemaError } from "./storeSchemaError.js";
import { applyStorePragmas } from "./applyStorePragmas.js";
import type { OverviewRunRow } from "../overviewSummary.js";
import { RunSubmissionExistsError, type RunSubmissionRecord } from "../submission.js";
import { nextFinishedAt } from "../runStatusClock.js";
import type { ArtifactExpiredReason } from "../../artifacts/record.js";
import { indexDeclaredDeliverables } from "../../artifacts/indexDeclared.js";
import { recoverRefreshingArtifacts } from "../../artifacts/refresh.js";
import { ownerScope, type OwnerScope } from "../../owner/ownerScope.js";
import { runNotFoundMessage } from "../../owner/runOwner.js";
import { sqliteArtifactStore } from "./artifactStore.js";
import type { ArtifactStorePort } from "../../artifacts/storePort.js";
import { readRunIdentityRow } from "./runIdentity.js";
import {
  expireIndexedRun,
  expireSlimmedIndexed,
  logArtifactIndexFailure,
  repairMissingIndexed,
  restorePresentSlimmedIndexed,
} from "../artifactRetention.js";
import { stampIndexedExpiresAt } from "../indexedExpiry.js";

import { SqliteRevisionStore } from "./revisionStore.js";
import { SqliteRunEventStore } from "./runEventStore.js";
import type { RunEventStore } from "../../engine/eventStore.js";
import type { RevisionStore } from "../../catalog/revisionStore.js";

type SqliteRunStoreOpenerMode = "assert" | "migrate";

type RunRow = {
  run_id: string;
  pipeline_id: string;
  task_id: string | null;
  task_yaml: string;
  status: string;
  created_at: string;
  updated_at: string;
  checkout_root: string | null;
  pipeline_dag_json: string | null;
  git_sha: string | null;
  ci_pr_url: string | null;
  ci_job_url: string | null;
  pipeline_path: string | null;
  task_path: string | null;
  project_root: string | null;
  repository: string | null;
  ref: string | null;
  resolved_sha: string | null;
  run_branch: string | null;
  git_author_name: string | null;
  git_author_email: string | null;
  cancel_reason: string | null;
  finished_at: string | null;
  slimmed_at: string | null;
  disk_bytes: number | null;
  disk_measured_at: string | null;
  config_origins_json: string | null;
  pipeline_source: string | null;
  pipeline_body: string | null;
  caller_id: string | null;
  origin: string | null;
  run_manifest: string | null;
  skip_gates: number | null;
  owner_scope: string;
  catalog_revision: string | null;
  engine: string | null;
};

type StageRow = {
  run_id: string;
  stage_id: string;
  status: string | null;
  summary: string | null;
  envelope_json: string | null;
  started_at: string | null;
  finished_at: string | null;
};

type EventRow = {
  at: string;
  event: string;
  payload_json: string | null;
};

type ExecutionRow = {
  run_id: string;
  stage_id: string;
  attempt: number;
  status: string;
  verification_outcome: StageExecution["verification_outcome"] | null;
  started_at: string | null;
  finished_at: string | null;
  envelope_json: string | null;
  cost_usd: number | null;
  usage_json: string | null;
  auto_resume_count: number | null;
  function_route_json: string | null;
};

const EXECUTION_SELECT_COLS =
  `run_id, stage_id, attempt, status, verification_outcome, started_at, finished_at, envelope_json, cost_usd, usage_json, auto_resume_count, function_route_json`;

type VerificationCheckResultRow = {
  run_id: string;
  stage_id: string;
  attempt: number;
  check_id: string;
  check_type: VerificationCheckResult["check_type"];
  status: VerificationCheckResult["status"];
  started_at: string | null;
  finished_at: string | null;
  evidence_json: string | null;
};

type FeedbackLoopRow = {
  run_id: string;
  loop_id: string;
  source_stage_id: string;
  source_attempt: number;
  policy_json: string;
  state: string;
  current_replay_id: string | null;
  current_replay_number: number | null;
  deferred_send_back_json: string | null;
  created_at: string;
  updated_at: string;
};

type FeedbackReplayRow = {
  run_id: string;
  replay_id: string;
  loop_id: string;
  source_stage_id: string;
  source_attempt: number;
  target_stage_id: string;
  replay_number: number;
  max_replays: number;
  replay_session: string;
  route_stage_ids_json: string;
  feedback_envelope_json: string;
  status: string;
  created_at: string;
  updated_at: string;
};

type FeedbackReplayStagePassRow = {
  run_id: string;
  replay_id: string;
  stage_id: string;
  stage_attempt: number;
  session_origin_attempt: number | null;
  session_mode: string;
  status: string;
  started_at: string | null;
  finished_at: string | null;
  emitted_envelope_json: string | null;
};

type ForkGenerationRow = {
  run_id: string;
  generation_id: string;
  replay_id: string | null;
  fork_parent_stage_id: string;
  generation_number: number;
  clone_stage_ids_json: string;
  status: string;
  created_at: string;
  updated_at: string;
};

type TriggerRow = {
  id: string;
  definition_ref: string;
  enabled: number;
  last_fired_at: string | null;
  last_run_id: string | null;
  next_run_at: string | null;
  created_at: string;
  updated_at: string;
};

const ensuredStageDirs = new Set<string>();

function functionRouteFromJson(raw: string | null): FunctionRouteRecord | undefined {
  if (raw == null) return undefined;
  try {
    const value = JSON.parse(raw) as FunctionRouteRecord;
    if (value?.status === "selected" && Array.isArray(value.nextStageIds)) return value;
    if (value?.status === "error") return value;
  } catch {
    return undefined;
  }
  return undefined;
}

function executionFromRow(row: ExecutionRow): StageExecution {
  const functionRoute = functionRouteFromJson(row.function_route_json);
  return {
    run_id: row.run_id,
    stage_id: row.stage_id,
    attempt: row.attempt,
    status: row.status as StageExecution["status"],
    verification_outcome: row.verification_outcome ?? "not_run",
    ...(row.started_at != null ? { started_at: row.started_at } : {}),
    ...(row.finished_at != null ? { finished_at: row.finished_at } : {}),
    envelope: row.envelope_json
      ? (JSON.parse(row.envelope_json) as StageExecution["envelope"])
      : null,
    ...(row.cost_usd != null ? { cost_usd: row.cost_usd } : {}),
    ...(row.usage_json != null
      ? { usage: JSON.parse(row.usage_json) as StageUsage }
      : {}),
    auto_resume_count: row.auto_resume_count ?? 0,
    ...(functionRoute !== undefined ? { function_route: functionRoute } : {}),
  };
}

function verificationCheckResultFromRow(
  row: VerificationCheckResultRow,
): VerificationCheckResult {
  return {
    run_id: row.run_id,
    stage_id: row.stage_id,
    attempt: row.attempt,
    check_id: row.check_id,
    check_type: row.check_type,
    status: row.status,
    ...(row.started_at != null ? { started_at: row.started_at } : {}),
    ...(row.finished_at != null ? { finished_at: row.finished_at } : {}),
    ...(row.evidence_json != null
      ? { evidence: JSON.parse(row.evidence_json) as Record<string, unknown> }
      : {}),
  };
}

function feedbackLoopFromRow(row: FeedbackLoopRow): FeedbackLoopRecord {
  return {
    run_id: row.run_id,
    loop_id: row.loop_id,
    source_stage_id: row.source_stage_id,
    source_attempt: row.source_attempt,
    policy: JSON.parse(row.policy_json) as FeedbackLoopConfig,
    state: row.state as FeedbackLoopRecord["state"],
    ...(row.current_replay_id != null
      ? { current_replay_id: row.current_replay_id }
      : {}),
    ...(row.current_replay_number != null
      ? { current_replay_number: row.current_replay_number }
      : {}),
    ...(row.deferred_send_back_json != null
      ? {
          deferred_send_back: JSON.parse(
            row.deferred_send_back_json,
          ) as FeedbackLoopRecord["deferred_send_back"],
        }
      : {}),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function triggerFromRow(row: TriggerRow): TriggerRecord {
  return {
    id: row.id,
    definition_ref: row.definition_ref,
    enabled: row.enabled !== 0,
    ...(row.last_fired_at != null ? { last_fired_at: row.last_fired_at } : {}),
    ...(row.last_run_id != null ? { last_run_id: row.last_run_id } : {}),
    ...(row.next_run_at != null ? { next_run_at: row.next_run_at } : {}),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function feedbackReplayFromRow(row: FeedbackReplayRow): FeedbackReplayRecord {
  return {
    run_id: row.run_id,
    replay_id: row.replay_id,
    loop_id: row.loop_id,
    source_stage_id: row.source_stage_id,
    source_attempt: row.source_attempt,
    target_stage_id: row.target_stage_id,
    replay_number: row.replay_number,
    max_replays: row.max_replays,
    replay_session: row.replay_session as FeedbackReplayRecord["replay_session"],
    route_stage_ids: JSON.parse(row.route_stage_ids_json) as string[],
    feedback_envelope: JSON.parse(row.feedback_envelope_json) as StageEnvelope,
    status: row.status as FeedbackReplayRecord["status"],
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function feedbackReplayStagePassFromRow(
  row: FeedbackReplayStagePassRow,
): FeedbackReplayStagePassRecord {
  return {
    run_id: row.run_id,
    replay_id: row.replay_id,
    stage_id: row.stage_id,
    stage_attempt: row.stage_attempt,
    ...(row.session_origin_attempt != null
      ? { session_origin_attempt: row.session_origin_attempt }
      : {}),
    session_mode: row.session_mode as FeedbackReplayStagePassRecord["session_mode"],
    status: row.status as FeedbackReplayStagePassRecord["status"],
    ...(row.started_at != null ? { started_at: row.started_at } : {}),
    ...(row.finished_at != null ? { finished_at: row.finished_at } : {}),
    ...(row.emitted_envelope_json != null
      ? {
          emitted_envelope: JSON.parse(
            row.emitted_envelope_json,
          ) as StageEnvelope,
        }
      : {}),
  };
}

function forkGenerationFromRow(row: ForkGenerationRow): ForkGenerationRecord {
  return {
    run_id: row.run_id,
    generation_id: row.generation_id,
    ...(row.replay_id != null ? { replay_id: row.replay_id } : {}),
    fork_parent_stage_id: row.fork_parent_stage_id,
    generation_number: row.generation_number,
    clone_stage_ids: JSON.parse(row.clone_stage_ids_json) as string[],
    status: row.status as ForkGenerationRecord["status"],
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export class SqliteRunStore implements RunStore {
  private readonly db: Database.Database;
  readonly revisions: RevisionStore;
  readonly runEvents: RunEventStore;
  readonly evals: EvalStorePort;
  readonly functions: FunctionStorePort;
  readonly a2a: A2aStorePort;
  private migratePromise: Promise<void>;
  /** Where each owner's indexed-artifact repair resumes, so one owner's short page never resets another's. */
  private readonly indexedRepairAfterKey = new Map<string, string>();
  private onRunTerminal?: RunTerminalHook;
  private artifactRefresh?: import("../../artifacts/refresh.js").ArtifactRefresh;
  private artifactStore: ArtifactStorePort | undefined;

  constructor(
    private readonly storeRoot: string,
    options?: { openerMode?: SqliteRunStoreOpenerMode; onRunTerminal?: RunTerminalHook },
  ) {
    this.onRunTerminal = options?.onRunTerminal;
    const openerMode =
      options?.openerMode ??
      (process.env.VITEST === "true" ? "migrate" : "assert");
    const dbPath = path.join(storeRoot, "state.db");
    if (openerMode === "assert") {
      if (!existsSync(dbPath)) {
        throw new StoreSchemaError(
          "store_schema_migration_required: database file is missing",
          "store_schema_migration_required",
        );
      }
      this.db = new Database(dbPath);
      applyStorePragmas(this.db);
      assertSchemaVersion(this.db);
      this.revisions = new SqliteRevisionStore(this.db);
      this.runEvents = new SqliteRunEventStore(this.db);
      this.evals = new SqliteEvalStore(this.db, () => this.ready());
      this.functions = new SqliteFunctionStore(this.db, () => this.ready());
      this.a2a = new SqliteA2aStore(this.db);
      this.migratePromise = Promise.resolve();
      return;
    }
    this.db = new Database(dbPath);
    applyStorePragmas(this.db);
    applyPendingMigrations(this.db);
    this.revisions = new SqliteRevisionStore(this.db);
    this.runEvents = new SqliteRunEventStore(this.db);
    this.evals = new SqliteEvalStore(this.db, () => this.ready());
    this.functions = new SqliteFunctionStore(this.db, () => this.ready());
    this.a2a = new SqliteA2aStore(this.db);
    this.migratePromise = importDiskRunsIfEmpty(this.db, storeRoot).then(() => undefined);
  }

  setOnRunTerminal(hook: RunTerminalHook | undefined): void {
    this.onRunTerminal = hook;
  }

  setArtifactRefresh(refresh: import("../../artifacts/refresh.js").ArtifactRefresh | undefined): void {
    this.artifactRefresh = refresh;
  }

  setArtifactStore(artifacts: ArtifactStorePort | undefined): void {
    this.artifactStore = artifacts;
  }

  /** Await one-shot disk import before catalog reads (create paths also wait). */
  async ready(): Promise<void> {
    await this.migratePromise;
  }

  async close(): Promise<void> {
    await this.ready();
    this.db.pragma("wal_checkpoint(TRUNCATE)");
    this.db.close();
  }

  async snapshotInto(destPath: string): Promise<{ userVersion: number }> {
    await this.ready();
    const userVersion = this.db.pragma("user_version", {
      simple: true,
    }) as number;
    const escaped = destPath.replace(/'/g, "''");
    this.db.exec(`VACUUM INTO '${escaped}'`);
    return { userVersion };
  }

  /**
   * The connection this store owns, for the one caller allowed to share it: the composition root
   * wiring the A2A tables into the same `state.db` file. Not part of the `RunStore` interface.
   */
  get connection(): Database.Database {
    return this.db;
  }

  getWorkspaceDir(runId: string): string {
    return runWorkspaceDir(this.storeRoot, runId);
  }

  async createRun(input: CreateRunInput): Promise<CreatedRun> {
    await this.ready();
    const existing = input.dispatchKey ? await this.findRunByDispatchKey(input.owner, input.dispatchKey) : undefined;
    if (existing) return existing;
    const runId = input.runId ?? newRunId();
    const workspaceDir = this.getWorkspaceDir(runId);
    if (!input.dispatchKey) await mkdir(path.join(workspaceDir, "stages"), { recursive: true });

    const now = new Date().toISOString();
    const pipelinePath = input.pipelinePath
      ? normalizeCatalogPath(input.pipelinePath)
      : null;
    const taskPath = input.taskPath
      ? normalizeCatalogPath(input.taskPath)
      : null;
    const projectRoot = input.projectRoot
      ? normalizeCatalogPath(input.projectRoot)
      : null;
    const pipelineBody =
      input.pipelineBody ??
      (input.inlinePipeline !== undefined
        ? JSON.stringify(input.inlinePipeline)
        : null);
    const pipelineSource =
      input.pipelineSource ??
      (pipelineBody != null && pipelinePath == null ? "inline" : null);

    this.db.transaction(() => {
      if (input.submission) {
        const existing = this.readSubmission(input.owner, input.submission.key);
        if (existing) throw new RunSubmissionExistsError(existing);
      }
      const inserted = this.db
      .prepare(
        `INSERT INTO runs
          (run_id, pipeline_id, task_id, task_yaml, status, created_at, updated_at, checkout_root, pipeline_dag_json, git_sha, ci_pr_url, ci_job_url, pipeline_path, task_path, project_root, repository, ref, resolved_sha, run_branch, git_author_name, git_author_email, pipeline_source, pipeline_body, caller_id, origin, run_manifest, skip_gates, dispatch_key, owner_scope, catalog_revision, engine)
         VALUES
          (@run_id, @pipeline_id, @task_id, @task_yaml, @status, @created_at, @updated_at, @checkout_root, @pipeline_dag_json, @git_sha, @ci_pr_url, @ci_job_url, @pipeline_path, @task_path, @project_root, @repository, @ref, @resolved_sha, @run_branch, @git_author_name, @git_author_email, @pipeline_source, @pipeline_body, @caller_id, @origin, @run_manifest, @skip_gates, @dispatch_key, @owner_scope, @catalog_revision, @engine)
          ON CONFLICT(owner_scope, dispatch_key) DO NOTHING`,
      )
      .run({
        run_id: runId,
        dispatch_key: input.dispatchKey ?? null,
        pipeline_id: input.pipelineId,
        task_id: input.taskId ?? null,
        task_yaml: input.taskYaml,
        status: input.status ?? "running",
        created_at: now,
        updated_at: now,
        checkout_root: input.checkoutRoot ?? null,
        pipeline_dag_json: input.pipelineDag
          ? JSON.stringify(input.pipelineDag)
          : null,
        git_sha: input.gitSha ?? null,
        ci_pr_url: input.ciPrUrl ?? null,
        ci_job_url: input.ciJobUrl ?? null,
        pipeline_path: pipelinePath,
        task_path: taskPath,
        project_root: projectRoot,
        repository: input.repository ?? null,
        ref: input.ref ?? null,
        resolved_sha: input.resolvedSha ?? null,
        run_branch: input.runBranch ?? null,
        git_author_name: input.gitAuthorName ?? null,
        git_author_email: input.gitAuthorEmail ?? null,
        pipeline_source: pipelineSource,
        pipeline_body: pipelineBody,
        caller_id: input.callerId ?? null,
        origin: input.origin ?? null,
        run_manifest:
          input.runManifest !== undefined
            ? JSON.stringify(input.runManifest)
            : null,
        skip_gates:
          input.skipGates === undefined ? null : input.skipGates ? 1 : 0,
        owner_scope: input.owner.id,
        catalog_revision: input.catalogRevision ?? null,
        engine: input.engine ?? "current",
      });
      if (!inserted.changes) return;
      if (input.submission) {
        this.db.prepare("INSERT INTO run_submissions (owner_scope, submission_key, request_hash, run_id) VALUES (?, ?, ?, ?)")
          .run(input.owner.id, input.submission.key, input.submission.requestHash, runId);
      }
    })();

    if (input.dispatchKey) {
      const selected = await this.findRunByDispatchKey(input.owner, input.dispatchKey);
      if (selected && selected.runId !== runId) return selected;
      if (selected === undefined) throw new Error(`Run was not created for dispatch key: ${input.dispatchKey}`);
      await mkdir(path.join(workspaceDir, "stages"), { recursive: true });
    }
    return { runId, workspaceDir, ...(input.dispatchKey ? { created: true } : {}) };
  }

  async findRunByDispatchKey(owner: OwnerScope, dispatchKey: string): Promise<CreatedRun | undefined> {
    await this.ready();
    const row = this.db.prepare("SELECT run_id FROM runs WHERE dispatch_key = ? AND owner_scope = ?").get(dispatchKey, owner.id) as { run_id: string } | undefined;
    return row ? { runId: row.run_id, workspaceDir: this.getWorkspaceDir(row.run_id), created: false } : undefined;
  }

  private readSubmission(owner: OwnerScope, key: string): RunSubmissionRecord | null {
    const row = this.db.prepare("SELECT submission_key AS key, request_hash AS requestHash, run_id AS runId FROM run_submissions WHERE owner_scope = ? AND submission_key = ?")
      .get(owner.id, key) as RunSubmissionRecord | undefined;
    return row ?? null;
  }

  async getRunBySubmission(owner: OwnerScope, key: string): Promise<RunSubmissionRecord | null> {
    await this.ready();
    return this.readSubmission(owner, key);
  }

  private artifacts(): ArtifactStorePort {
    return this.artifactStore ?? sqliteArtifactStore(this.db);
  }

  private async applyRunStatusUpdate(
    owner: OwnerScope,
    runId: string,
    status: RunStatus,
    expectedStatus: RunStatus | undefined,
  ): Promise<number> {
    const now = new Date().toISOString();
    const current = this.db
      .prepare(`SELECT finished_at FROM runs WHERE run_id = ?`)
      .get(runId) as { finished_at: string | null } | undefined;
    if (current === undefined) {
      throw new Error(`Run not found: ${runId}`);
    }
    const decision = nextFinishedAt({
      nextStatus: status,
      currentFinishedAt: current.finished_at,
      now,
    });
    const params: Record<string, unknown> = {
      run_id: runId,
      status,
      updated_at: now,
    };
    let finishedSql: string;
    if (decision.action === "stamp") {
      finishedSql = "finished_at = @finished_at";
      params.finished_at = decision.finishedAt;
    } else if (decision.action === "clear") {
      finishedSql = "finished_at = NULL";
    } else {
      finishedSql = "finished_at = finished_at";
    }
    const expectedClause =
      expectedStatus !== undefined
        ? " AND status = @expected_status"
        : "";
    if (expectedStatus !== undefined) {
      params.expected_status = expectedStatus;
    }
    const result = this.db
      .prepare(
        `UPDATE runs SET status = @status, updated_at = @updated_at, ${finishedSql}
         WHERE run_id = @run_id${expectedClause}`,
      )
      .run(params);
    if (result.changes > 0 && decision.action === "stamp") {
      try {
        await stampIndexedExpiresAt(this.artifacts(), owner, runId, status, decision.finishedAt);
      } catch (error) {
        logArtifactIndexFailure(`updateRunStatus ${runId}`, error);
      }
      if (
        (status === "succeeded" || status === "failed" || status === "cancelled") &&
        this.onRunTerminal !== undefined
      ) {
        try {
          this.onRunTerminal({ owner, runId, status, finishedAt: decision.finishedAt });
        } catch {
          // The hook never changes run status.
        }
      }
    }
    return result.changes;
  }

  async updateRunStatus(owner: OwnerScope, runId: string, status: RunStatus): Promise<void> {
    await this.ready();
    this.assertOwnsRun(owner, runId);
    if ((await this.applyRunStatusUpdate(owner, runId, status, undefined)) === 0) {
      throw new Error(`Run not found: ${runId}`);
    }
  }

  async tryUpdateRunStatus(
    owner: OwnerScope,
    runId: string,
    status: RunStatus,
    expectedStatus: RunStatus,
  ): Promise<boolean> {
    await this.ready();
    this.assertOwnsRun(owner, runId);
    const changes = await this.applyRunStatusUpdate(owner, runId, status, expectedStatus);
    if (changes > 0) return true;
    const exists = this.db
      .prepare(`SELECT 1 AS ok FROM runs WHERE run_id = ?`)
      .get(runId);
    if (exists === undefined) {
      throw new Error(`Run not found: ${runId}`);
    }
    return false;
  }

  async patchRunWorkspaceBinding(
    owner: OwnerScope,
    runId: string,
    patch: {
      checkoutRoot?: string;
      repository?: string;
      ref?: string;
      resolvedSha?: string;
      runBranch?: string;
    },
  ): Promise<void> {
    await this.ready();
    const sets: string[] = ["updated_at = @updated_at"];
    const params: Record<string, unknown> = {
      run_id: runId,
      owner_scope: owner.id,
      updated_at: new Date().toISOString(),
    };
    if (patch.checkoutRoot !== undefined) {
      sets.push("checkout_root = @checkout_root");
      params.checkout_root = patch.checkoutRoot;
    }
    if (patch.repository !== undefined) {
      sets.push("repository = @repository");
      params.repository = patch.repository;
    }
    if (patch.ref !== undefined) {
      sets.push("ref = @ref");
      params.ref = patch.ref;
    }
    if (patch.resolvedSha !== undefined) {
      sets.push("resolved_sha = @resolved_sha");
      params.resolved_sha = patch.resolvedSha;
    }
    if (patch.runBranch !== undefined) {
      sets.push("run_branch = @run_branch");
      params.run_branch = patch.runBranch;
    }
    if (sets.length === 1) {
      return;
    }
    const result = this.db
      .prepare(`UPDATE runs SET ${sets.join(", ")} WHERE run_id = @run_id AND owner_scope = @owner_scope`)
      .run(params);
    if (result.changes === 0) {
      throw new Error(`Run not found: ${runId}`);
    }
  }

  async appendConfigOrigins(
    owner: OwnerScope,
    runId: string,
    origins: ConfigOriginRecord[],
  ): Promise<void> {
    await this.ready();
    if (origins.length === 0) return;
    const row = this.getRunRow(owner, runId);
    const existing: ConfigOriginRecord[] = row.config_origins_json
      ? (JSON.parse(row.config_origins_json) as ConfigOriginRecord[])
      : [];
    const keyOf = (o: ConfigOriginRecord) =>
      `${o.name}\0${o.origin}\0${o.path ?? ""}`;
    const seen = new Set(existing.map(keyOf));
    const merged = [...existing];
    for (const origin of origins) {
      const key = keyOf(origin);
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(origin);
    }
    if (merged.length === existing.length) return;
    const result = this.db
      .prepare(
        `UPDATE runs SET config_origins_json = @config_origins_json, updated_at = @updated_at WHERE run_id = @run_id`,
      )
      .run({
        run_id: runId,
        config_origins_json: JSON.stringify(merged),
        updated_at: new Date().toISOString(),
      });
    if (result.changes === 0) {
      throw new Error(`Run not found: ${runId}`);
    }
  }

  async setCancelReason(owner: OwnerScope, runId: string, reason: string): Promise<void> {
    await this.ready();
    this.assertOwnsRun(owner, runId);
    const result = this.db
      .prepare(
        `UPDATE runs SET cancel_reason = @cancel_reason, updated_at = @updated_at WHERE run_id = @run_id`,
      )
      .run({
        run_id: runId,
        cancel_reason: reason,
        updated_at: new Date().toISOString(),
      });
    if (result.changes === 0) {
      throw new Error(`Run not found: ${runId}`);
    }
  }

  async setRunDiskUsage(
    owner: OwnerScope,
    runId: string,
    diskBytes: number,
    measuredAt: string,
  ): Promise<void> {
    await this.ready();
    this.assertOwnsRun(owner, runId);
    const result = this.db
      .prepare(
        `UPDATE runs SET disk_bytes = @disk_bytes, disk_measured_at = @disk_measured_at
         WHERE run_id = @run_id`,
      )
      .run({
        run_id: runId,
        disk_bytes: diskBytes,
        disk_measured_at: measuredAt,
      });
    if (result.changes === 0) {
      throw new Error(`Run not found: ${runId}`);
    }
  }

  async setSlimmedAt(owner: OwnerScope, runId: string, slimmedAt: string): Promise<void> {
    await this.ready();
    this.assertOwnsRun(owner, runId);
    const result = this.db
      .prepare(
        `UPDATE runs SET slimmed_at = @slimmed_at WHERE run_id = @run_id`,
      )
      .run({
        run_id: runId,
        slimmed_at: slimmedAt,
      });
    if (result.changes === 0) {
      throw new Error(`Run not found: ${runId}`);
    }
  }

  async markIndexedArtifactsExpired(
    owner: OwnerScope,
    runId: string,
    reason: ArtifactExpiredReason,
    now: string,
  ): Promise<void> {
    await this.ready();
    if (!this.ownsRun(owner, runId)) return;
    await expireIndexedRun(this.artifacts(), owner, runId, reason, now);
  }

  async markSlimmedIndexedArtifacts(
    owner: OwnerScope,
    runId: string,
    maxBytes: number,
    now: string,
  ): Promise<string[]> {
    await this.ready();
    this.assertOwnsRun(owner, runId);
    return expireSlimmedIndexed(this.artifacts(), owner, this.getWorkspaceDir(runId), runId, maxBytes, now);
  }

  async restorePresentSlimmedIndexedArtifacts(
    owner: OwnerScope,
    runId: string,
    keys: readonly string[],
  ): Promise<void> {
    await this.ready();
    this.assertOwnsRun(owner, runId);
    await restorePresentSlimmedIndexed(this.artifacts(), owner, this.getWorkspaceDir(runId), keys);
  }

  async repairMissingIndexedArtifacts(owner: OwnerScope, now: string, limit?: number): Promise<void> {
    await this.ready();
    const workspaceDirForRun = (runId: string) => this.getWorkspaceDir(runId);
    const afterKey = await repairMissingIndexed(
      this.artifacts(),
      owner,
      workspaceDirForRun,
      now,
      {
        recoverRefreshing: () =>
          this.artifactRefresh
            ? this.artifactRefresh.recoverRefreshingArtifacts(this.artifacts(), owner, "sweep")
            : recoverRefreshingArtifacts(this.artifacts(), owner, "sweep"),
        repairSearch: () => this.artifacts().reindexDirty(owner, { workspaceDirForRun }),
        runStatus: async (runId) => (await this.readRunIdentity(owner, runId))?.status,
      },
      limit,
      this.indexedRepairAfterKey.get(owner.id) ?? "",
    );
    if (afterKey === "") this.indexedRepairAfterKey.delete(owner.id);
    else this.indexedRepairAfterKey.set(owner.id, afterKey);
  }

  async deleteRun(owner: OwnerScope, runId: string): Promise<void> {
    await this.ready();
    this.assertOwnsRun(owner, runId);
    const deleteAll = this.db.transaction(() => {
      const exists = this.db
        .prepare(`SELECT 1 AS ok FROM runs WHERE run_id = ?`)
        .get(runId) as { ok: number } | undefined;
      if (exists === undefined) {
        throw new Error(`Run not found: ${runId}`);
      }
      this.db.prepare(`DELETE FROM stage_events WHERE run_id = ?`).run(runId);
      this.db.prepare(`DELETE FROM run_events WHERE run_id = ?`).run(runId);
      this.db
        .prepare(`DELETE FROM verification_check_results WHERE run_id = ?`)
        .run(runId);
      this.db.prepare(`DELETE FROM stage_executions WHERE run_id = ?`).run(runId);
      this.db
        .prepare(`DELETE FROM feedback_replay_stage_passes WHERE run_id = ?`)
        .run(runId);
      this.db.prepare(`DELETE FROM fork_generations WHERE run_id = ?`).run(runId);
      this.db.prepare(`DELETE FROM feedback_replays WHERE run_id = ?`).run(runId);
      this.db.prepare(`DELETE FROM feedback_loops WHERE run_id = ?`).run(runId);
      this.db.prepare(`DELETE FROM stages WHERE run_id = ?`).run(runId);
      this.db.prepare(`DELETE FROM run_submissions WHERE run_id = ?`).run(runId);
      this.db.prepare(`DELETE FROM runs WHERE run_id = ?`).run(runId);
    });
    deleteAll();
  }

  async updatePipelineDag(
    owner: OwnerScope,
    runId: string,
    dag: RunPipelineDagSnapshot,
  ): Promise<void> {
    await this.ready();
    this.assertOwnsRun(owner, runId);
    const result = this.db
      .prepare(
        `UPDATE runs SET pipeline_dag_json = @pipeline_dag_json, updated_at = @updated_at WHERE run_id = @run_id`,
      )
      .run({
        run_id: runId,
        pipeline_dag_json: JSON.stringify(dag),
        updated_at: new Date().toISOString(),
      });
    if (result.changes === 0) {
      throw new Error(`Run not found: ${runId}`);
    }
  }

  async readRunMeta(owner: OwnerScope, runId: string): Promise<RunMeta> {
    await this.ready();
    return this.runMetaFromRow(this.getRunRow(owner, runId));
  }

  async readRunOwnerAllOwners(runId: string): Promise<OwnerScope | undefined> {
    await this.ready();
    const row = this.db.prepare(`SELECT owner_scope FROM runs WHERE run_id = ?`).get(runId) as
      | { owner_scope: string }
      | undefined;
    return row === undefined ? undefined : ownerScope(row.owner_scope);
  }

  async readRunIdentity(owner: OwnerScope, runId: string): Promise<RunIdentity | undefined> {
    await this.ready();
    return readRunIdentityRow(this.db, owner, runId);
  }

  async readRunOrigin(owner: OwnerScope, runId: string): Promise<string | null> {
    await this.ready();
    const row = this.db
      .prepare(`SELECT origin FROM runs WHERE run_id = ? AND owner_scope = ?`)
      .get(runId, owner.id) as { origin: string | null } | undefined;
    return row?.origin ?? null;
  }

  async readTaskYaml(owner: OwnerScope, runId: string): Promise<string> {
    await this.ready();
    return this.getRunRow(owner, runId).task_yaml;
  }

  async readPipelineBody(owner: OwnerScope, runId: string): Promise<string | null> {
    await this.ready();
    return this.getRunRow(owner, runId).pipeline_body;
  }

  async updateRunManifest(owner: OwnerScope, runId: string, manifest: unknown): Promise<void> {
    await this.ready();
    this.assertOwnsRun(owner, runId);
    const result = this.db
      .prepare(
        `UPDATE runs SET run_manifest = @run_manifest, updated_at = @updated_at WHERE run_id = @run_id`,
      )
      .run({
        run_id: runId,
        run_manifest:
          manifest === null || manifest === undefined
            ? null
            : JSON.stringify(manifest),
        updated_at: new Date().toISOString(),
      });
    if (result.changes === 0) {
      throw new Error(`Run not found: ${runId}`);
    }
  }

  async ensureStageWorkspace(owner: OwnerScope, runId: string, stageId: string): Promise<void> {
    await this.ready();
    this.getRunRow(owner, runId);
    const workspaceDir = this.getWorkspaceDir(runId);
    const dir = stageDir(workspaceDir, stageId);
    if (!ensuredStageDirs.has(dir)) {
      await mkdir(dir, { recursive: true });
      ensuredStageDirs.add(dir);
    }
    this.db
      .prepare(
        `INSERT OR IGNORE INTO stages (run_id, stage_id, status)
         VALUES (@run_id, @stage_id, @status)`,
      )
      .run({ run_id: runId, stage_id: stageId, status: "pending" });
  }

  async ensureAttemptWorkspace(
    owner: OwnerScope,
    runId: string,
    stageId: string,
    attempt: number,
  ): Promise<void> {
    await this.ready();
    await this.ensureStageWorkspace(owner, runId, stageId);
    this.getRunRow(owner, runId);
    const workspaceDir = this.getWorkspaceDir(runId);
    const key = `${runId}:${stageId}:${attempt}`;
    if (!ensuredStageDirs.has(key)) {
      await mkdir(attemptArtifactsDir(workspaceDir, stageId, attempt), {
        recursive: true,
      });
      await mkdir(attemptAgentDir(workspaceDir, stageId, attempt), {
        recursive: true,
      });
      ensuredStageDirs.add(key);
    }
  }

  async createStageExecution(
    owner: OwnerScope,
    runId: string,
    stageId: string,
  ): Promise<StageExecution> {
    await this.ready();
    this.getRunRow(owner, runId);
    return this.db.transaction(() => {
      const maxRow = this.db
        .prepare(
          `SELECT MAX(attempt) AS max_attempt FROM stage_executions
           WHERE run_id = ? AND stage_id = ?`,
        )
        .get(runId, stageId) as { max_attempt: number | null } | undefined;
      const attempt = (maxRow?.max_attempt ?? 0) + 1;
      this.db
        .prepare(
          `INSERT INTO stage_executions (run_id, stage_id, attempt, status, verification_outcome)
           VALUES (@run_id, @stage_id, @attempt, @status, @verification_outcome)`,
        )
        .run({
          run_id: runId,
          stage_id: stageId,
          attempt,
          status: "pending",
          verification_outcome: "not_run",
        });
      const row = this.db
        .prepare(
          `SELECT ${EXECUTION_SELECT_COLS}
           FROM stage_executions
           WHERE run_id = ? AND stage_id = ? AND attempt = ?`,
        )
        .get(runId, stageId, attempt) as ExecutionRow;
      return executionFromRow(row);
    })();
  }

  async listStageExecutions(
    owner: OwnerScope,
    runId: string,
    stageId: string,
  ): Promise<StageExecution[]> {
    await this.ready();
    if (!this.ownsRun(owner, runId)) return [];
    const rows = this.db
      .prepare(
        `SELECT ${EXECUTION_SELECT_COLS}
         FROM stage_executions
         WHERE run_id = ? AND stage_id = ?
         ORDER BY attempt ASC`,
      )
      .all(runId, stageId) as ExecutionRow[];
    return rows.map(executionFromRow);
  }

  async getLatestStageExecution(
    owner: OwnerScope,
    runId: string,
    stageId: string,
  ): Promise<StageExecution | null> {
    await this.ready();
    if (!this.ownsRun(owner, runId)) return null;
    const row = this.db
      .prepare(
        `SELECT ${EXECUTION_SELECT_COLS}
         FROM stage_executions
         WHERE run_id = ? AND stage_id = ?
         ORDER BY attempt DESC
         LIMIT 1`,
      )
      .get(runId, stageId) as ExecutionRow | undefined;
    return row ? executionFromRow(row) : null;
  }

  async countStageAttempts(owner: OwnerScope, runId: string, stageId: string): Promise<number> {
    await this.ready();
    if (!this.ownsRun(owner, runId)) return 0;
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM stage_executions
         WHERE run_id = ? AND stage_id = ?`,
      )
      .get(runId, stageId) as { n: number };
    return row.n;
  }

  async getStageExecution(
    owner: OwnerScope,
    runId: string,
    stageId: string,
    attempt: number,
  ): Promise<StageExecution> {
    await this.ready();
    this.assertOwnsRun(owner, runId);
    const row = this.db
      .prepare(
        `SELECT ${EXECUTION_SELECT_COLS}
         FROM stage_executions
         WHERE run_id = ? AND stage_id = ? AND attempt = ?`,
      )
      .get(runId, stageId, attempt) as ExecutionRow | undefined;
    if (!row) {
      throw new Error(
        `Stage execution not found: ${runId}/${stageId} attempt ${attempt}`,
      );
    }
    return executionFromRow(row);
  }

  async listInterruptedStageExecutions(owner: OwnerScope): Promise<StageExecution[]> {
    return (await this.queryInterruptedStageExecutions(owner)).map(({ row }) => row);
  }

  async listInterruptedStageExecutionsAllOwners(): Promise<OwnedRow<StageExecution>[]> {
    return this.queryInterruptedStageExecutions(undefined);
  }

  private async queryInterruptedStageExecutions(owner: OwnerScope | undefined): Promise<OwnedRow<StageExecution>[]> {
    await this.ready();
    const rows = this.db
      .prepare(
        `SELECT ${EXECUTION_SELECT_COLS.split(", ").map((col) => `e.${col}`).join(", ")}, r.owner_scope AS run_owner_scope
         FROM stage_executions e
         JOIN runs r ON r.run_id = e.run_id
         WHERE e.status = 'interrupted'
           AND (@owner IS NULL OR r.owner_scope = @owner)
           AND e.attempt = (
             SELECT MAX(e2.attempt)
             FROM stage_executions e2
             WHERE e2.run_id = e.run_id AND e2.stage_id = e.stage_id
           )
         ORDER BY e.run_id ASC, e.stage_id ASC, e.attempt ASC`,
      )
      .all({ owner: owner?.id ?? null }) as Array<ExecutionRow & { run_owner_scope: string }>;
    return rows.map((row) => ({ owner: ownerScope(row.run_owner_scope), row: executionFromRow(row) }));
  }

  async updateStageExecution(
    owner: OwnerScope,
    runId: string,
    stageId: string,
    attempt: number,
    patch: StageExecutionPatch,
  ): Promise<void> {
    await this.ready();
    this.assertOwnsRun(owner, runId);
    const sets: string[] = [];
    const params: Record<string, unknown> = {
      run_id: runId,
      stage_id: stageId,
      attempt,
    };
    if (patch.status !== undefined) {
      sets.push("status = @status");
      params.status = patch.status;
    }
    if (patch.verification_outcome !== undefined) {
      sets.push("verification_outcome = @verification_outcome");
      params.verification_outcome = patch.verification_outcome;
    }
    if (patch.started_at !== undefined) {
      sets.push("started_at = @started_at");
      params.started_at = patch.started_at;
    }
    if (patch.finished_at !== undefined) {
      sets.push("finished_at = @finished_at");
      params.finished_at = patch.finished_at;
    }
    if (patch.envelope !== undefined) {
      sets.push("envelope_json = @envelope_json");
      params.envelope_json =
        patch.envelope != null ? JSON.stringify(patch.envelope) : null;
    }
    if (patch.cost_usd !== undefined) {
      sets.push("cost_usd = @cost_usd");
      params.cost_usd = patch.cost_usd;
    }
    if (patch.usage !== undefined) {
      sets.push("usage_json = @usage_json");
      params.usage_json = JSON.stringify(patch.usage);
    }
    if (patch.auto_resume_count !== undefined) {
      sets.push("auto_resume_count = @auto_resume_count");
      params.auto_resume_count = patch.auto_resume_count;
    }
    if (patch.function_route !== undefined) {
      sets.push("function_route_json = @function_route_json");
      params.function_route_json =
        patch.function_route != null ? JSON.stringify(patch.function_route) : null;
    }
    if (sets.length === 0) return;
    const result = this.db
      .prepare(
        `UPDATE stage_executions SET ${sets.join(", ")}
         WHERE run_id = @run_id AND stage_id = @stage_id AND attempt = @attempt`,
      )
      .run(params);
    if (result.changes === 0) {
      throw new Error(
        `Stage execution not found: ${runId}/${stageId} attempt ${attempt}`,
      );
    }
  }

  async upsertVerificationCheckResult(
    owner: OwnerScope,
    runId: string,
    stageId: string,
    result: VerificationCheckResultPatch,
    options?: { attempt?: number },
  ): Promise<void> {
    await this.ready();
    this.assertOwnsRun(owner, runId);
    const attempt = options?.attempt ?? 1;
    await this.getStageExecution(owner, runId, stageId, attempt);
    this.db
      .prepare(
        `INSERT INTO verification_check_results
          (run_id, stage_id, attempt, check_id, check_type, status, started_at, finished_at, evidence_json)
         VALUES
          (@run_id, @stage_id, @attempt, @check_id, @check_type, @status, @started_at, @finished_at, @evidence_json)
         ON CONFLICT(run_id, stage_id, attempt, check_id) DO UPDATE SET
          check_type = excluded.check_type,
          status = excluded.status,
          started_at = COALESCE(excluded.started_at, verification_check_results.started_at),
          finished_at = COALESCE(excluded.finished_at, verification_check_results.finished_at),
          evidence_json = COALESCE(excluded.evidence_json, verification_check_results.evidence_json)`,
      )
      .run({
        run_id: runId,
        stage_id: stageId,
        attempt,
        check_id: result.check_id,
        check_type: result.check_type,
        status: result.status,
        started_at: result.started_at ?? null,
        finished_at: result.finished_at ?? null,
        evidence_json:
          result.evidence !== undefined ? JSON.stringify(result.evidence) : null,
      });
  }

  async listVerificationCheckResults(
    owner: OwnerScope,
    runId: string,
    stageId: string,
    attempt?: number,
  ): Promise<VerificationCheckResult[]> {
    await this.ready();
    if (!this.ownsRun(owner, runId)) return [];
    const rows = attempt === undefined
      ? (this.db
          .prepare(
            `SELECT run_id, stage_id, attempt, check_id, check_type, status, started_at, finished_at, evidence_json
             FROM verification_check_results
             WHERE run_id = ? AND stage_id = ?
             ORDER BY attempt ASC, rowid ASC`,
          )
          .all(runId, stageId) as VerificationCheckResultRow[])
      : (this.db
          .prepare(
            `SELECT run_id, stage_id, attempt, check_id, check_type, status, started_at, finished_at, evidence_json
             FROM verification_check_results
             WHERE run_id = ? AND stage_id = ? AND attempt = ?
             ORDER BY rowid ASC`,
          )
          .all(runId, stageId, attempt) as VerificationCheckResultRow[]);
    return rows.map(verificationCheckResultFromRow);
  }

  async writeEnvelope(
    owner: OwnerScope,
    runId: string,
    stageId: string,
    envelope: StageEnvelope,
    options?: { attempt?: number },
  ): Promise<void> {
    const attempt = options?.attempt ?? 1;
    await this.ensureAttemptWorkspace(owner, runId, stageId, attempt);
    this.db
      .prepare(
        `INSERT INTO stages
           (run_id, stage_id, status, summary, envelope_json)
         VALUES
           (@run_id, @stage_id, @status, @summary, @envelope_json)
         ON CONFLICT(run_id, stage_id) DO UPDATE SET
           summary = excluded.summary,
           envelope_json = excluded.envelope_json`,
      )
      .run({
        run_id: runId,
        stage_id: stageId,
        status: envelope.status === "success" ? "succeeded" : "failed",
        summary: envelope.summary,
        envelope_json: JSON.stringify(envelope),
      });

    await this.updateStageExecution(owner, runId, stageId, attempt, { envelope });
    try {
      await indexDeclaredDeliverables({
        owner,
        artifacts: this.artifacts(),
        store: this,
        runId,
        stageId,
        attempt,
        envelope,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`Artifact index failed for ${runId}/${stageId}: ${message}`);
    }
  }

  async readEnvelope(
    owner: OwnerScope,
    runId: string,
    stageId: string,
    attempt?: number,
  ): Promise<StageEnvelope> {
    await this.ready();
    this.assertOwnsRun(owner, runId);
    if (attempt !== undefined) {
      const execution = await this.getStageExecution(owner, runId, stageId, attempt);
      if (execution.envelope != null) {
        return execution.envelope;
      }
      throw new Error(`Envelope not found: ${runId}/${stageId}`);
    }
    const execution = await this.getLatestStageExecution(owner, runId, stageId);
    if (execution?.envelope != null) {
      return execution.envelope;
    }
    const fromStages = this.readEnvelopeFromDb(runId, stageId);
    if (fromStages != null) {
      return fromStages;
    }
    throw new Error(`Envelope not found: ${runId}/${stageId}`);
  }

  private readEnvelopeFromDb(
    runId: string,
    stageId: string,
  ): StageEnvelope | null {
    const row = this.db
      .prepare(
        `SELECT envelope_json FROM stages WHERE run_id = ? AND stage_id = ?`,
      )
      .get(runId, stageId) as { envelope_json: string | null } | undefined;
    if (row?.envelope_json == null) {
      return null;
    }
    return JSON.parse(row.envelope_json) as StageEnvelope;
  }

  async appendStageEvent(
    owner: OwnerScope,
    runId: string,
    stageId: string,
    event: StageLogLine,
    options?: { attempt?: number },
  ): Promise<void> {
    const attempt = options?.attempt ?? 1;
    await this.ensureAttemptWorkspace(owner, runId, stageId, attempt);
    const at = new Date().toISOString();
    const eventName = event.event;
    const rest: Record<string, unknown> = { ...event };
    delete rest.event;
    delete rest.at;
    this.db
      .prepare(
        `INSERT INTO stage_events (run_id, stage_id, attempt, at, event, payload_json)
         VALUES (@run_id, @stage_id, @attempt, @at, @event, @payload_json)`,
      )
      .run({
        run_id: runId,
        stage_id: stageId,
        attempt,
        at,
        event: eventName,
        payload_json: Object.keys(rest).length > 0 ? JSON.stringify(rest) : null,
      });

    this.updateStageStatusDenorm(runId, stageId, eventName, at);
  }

  /**
   * @remarks Intentional denormalization: mirrors lifecycle events into
   * `stages.status` for legacy compatibility. This column is not the
   * authoritative source for snapshot projection; status is event-derived
   * in `buildStageSnapshotFromStore`.
   */
  private updateStageStatusDenorm(
    runId: string,
    stageId: string,
    eventName: string,
    at: string,
  ): void {
    if (eventName === "started" || eventName === "resumed") {
      this.db
        .prepare(
          `UPDATE stages SET status = 'running', started_at = COALESCE(started_at, @at)
           WHERE run_id = @run_id AND stage_id = @stage_id`,
        )
        .run({ run_id: runId, stage_id: stageId, at });
    } else if (eventName === "waiting_for_input") {
      this.db
        .prepare(
          `UPDATE stages SET status = 'waiting_for_input'
           WHERE run_id = @run_id AND stage_id = @stage_id`,
        )
        .run({ run_id: runId, stage_id: stageId });
    } else if (eventName === "succeeded" || eventName === "failed") {
      this.db
        .prepare(
          `UPDATE stages SET status = @status, finished_at = @at
           WHERE run_id = @run_id AND stage_id = @stage_id`,
        )
        .run({
          run_id: runId,
          stage_id: stageId,
          status: eventName,
          at,
        });
    }
  }

  async listStageEvents(
    owner: OwnerScope,
    runId: string,
    stageId: string,
    attempt?: number,
  ): Promise<StageLogEvent[]> {
    await this.ready();
    if (!this.ownsRun(owner, runId)) return [];
    return this.loadEvents(runId, stageId, attempt);
  }

  async listRuns(owner: OwnerScope, filter?: ListRunsFilter): Promise<RunSummary[]> {
    return (await this.queryRuns(owner, filter)).map(({ row }) => row);
  }

  async listRunsAllOwners(filter?: ListRunsFilter): Promise<OwnedRow<RunSummary>[]> {
    return this.queryRuns(undefined, filter);
  }

  private async queryRuns(owner: OwnerScope | undefined, filter?: ListRunsFilter): Promise<OwnedRow<RunSummary>[]> {
    await this.ready();
    const clauses: string[] = [];
    const params: unknown[] = [];

    if (filter?.status !== undefined) {
      clauses.push("status = ?");
      params.push(filter.status);
    }
    if (filter?.since !== undefined) {
      clauses.push("created_at >= ?");
      params.push(filter.since);
    }
    if (filter?.pipeline !== undefined && filter.pipeline.trim().length > 0) {
      const pipeline = filter.pipeline.trim();
      const normalized = normalizeCatalogPath(pipeline);
      clauses.push(
        "(pipeline_id = ? OR pipeline_path = ? OR pipeline_path = ?)",
      );
      params.push(pipeline, pipeline, normalized);
    }
    if (filter?.caller_id !== undefined) {
      clauses.push("caller_id = ?");
      params.push(filter.caller_id);
    }
    if (owner !== undefined) {
      clauses.push("owner_scope = ?");
      params.push(owner.id);
    }
    if (filter?.origin === "eval") {
      clauses.push("origin = 'eval'");
    } else if (filter?.origin !== "any") {
      clauses.push("origin IS NOT 'eval'");
    }

    const where =
      clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .prepare(
        `SELECT run_id, pipeline_id, task_id, task_yaml, status, created_at, updated_at, checkout_root, pipeline_dag_json, git_sha, ci_pr_url, ci_job_url, pipeline_path, task_path, project_root, repository, ref, resolved_sha, run_branch, git_author_name, git_author_email, cancel_reason, finished_at, slimmed_at, disk_bytes, disk_measured_at, config_origins_json, pipeline_source, pipeline_body, caller_id, origin, run_manifest, skip_gates, owner_scope, catalog_revision, engine
         FROM runs ${where} ORDER BY created_at DESC`,
      )
      .all(...params) as RunRow[];

    const summaries: OwnedRow<RunSummary>[] = [];
    for (const row of rows) {
      const rowOwner = ownerScope(row.owner_scope);
      const dagSnapshot = this.readPipelineDagSnapshotFromRow(row);
      const stages = await this.loadStageSnapshots(rowOwner, row.run_id, dagSnapshot?.stage_ids);
      const { active_feedback_loop } = await this.loadFeedbackLoopHistory(rowOwner, row.run_id);
      summaries.push({
        owner: rowOwner,
        row: projectRunSummary(this.runMetaFromRow(row), stages, { active_feedback_loop }),
      });
    }
    return summaries;
  }

  async listRunStatRows(owner: OwnerScope, filter: ListRunStatsFilter): Promise<RunStatRow[]> {
    await this.ready();
    const clauses = ["created_at >= ?", "created_at <= ?", "origin IS NOT 'eval'"];
    const params: unknown[] = [filter.since, filter.until];
    if (filter.status !== undefined) {
      clauses.push("status = ?");
      params.push(filter.status);
    }
    if (filter.pipeline !== undefined && filter.pipeline.trim().length > 0) {
      const pipeline = filter.pipeline.trim();
      const normalized = normalizeCatalogPath(pipeline);
      clauses.push("(pipeline_id = ? OR pipeline_path = ? OR pipeline_path = ?)");
      params.push(pipeline, pipeline, normalized);
    }
    clauses.push("owner_scope = ?");
    params.push(owner.id);
    const rows = this.db
      .prepare(
        `SELECT pipeline_id, status, created_at FROM runs WHERE ${clauses.join(" AND ")} ORDER BY created_at ASC`,
      )
      .all(...params) as RunStatRow[];
    return rows;
  }

  async listRunOverviewRows(owner: OwnerScope, since: string): Promise<OverviewRunRow[]> {
    await this.ready();
    const rows = this.db
      .prepare(
        `SELECT r.run_id, r.pipeline_id, r.status, r.created_at, r.finished_at,
                (SELECT SUM(e.cost_usd) FROM stage_executions e WHERE e.run_id = r.run_id) AS cost_usd
         FROM runs r
         WHERE r.created_at >= ? AND r.origin IS NOT 'eval' AND r.owner_scope = ?
         ORDER BY r.created_at DESC`,
      )
      .all(since, owner.id) as Array<{
      run_id: string;
      pipeline_id: string;
      status: RunStatus;
      created_at: string;
      finished_at: string | null;
      cost_usd: number | null;
    }>;
    return rows.map((row) => ({
      run_id: row.run_id,
      pipeline_id: row.pipeline_id,
      status: row.status,
      created_at: row.created_at,
      ...(row.finished_at != null ? { finished_at: row.finished_at } : {}),
      ...(row.cost_usd != null ? { cost_usd: row.cost_usd } : {}),
    }));
  }


  async ensureProject(owner: OwnerScope, absPath: string): Promise<string> {
    await this.ready();
    const resolved = path.resolve(absPath);
    let st;
    try {
      st = statSync(resolved);
    } catch {
      throw new Error(`project_root does not exist: ${resolved}`);
    }
    if (!st.isDirectory()) {
      throw new Error(`project_root is not a directory: ${resolved}`);
    }
    const normalized = normalizeProjectRoot(absPath);
    if (normalized === path.parse(normalized).root) {
      throw new Error(`project_root must not be filesystem root: ${normalized}`);
    }
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO projects (owner_scope, project_root, created_at) VALUES (?, ?, ?)
         ON CONFLICT(owner_scope, project_root) DO NOTHING`,
      )
      .run(owner.id, normalized, now);
    return normalized;
  }

  async removeProject(owner: OwnerScope, absPath: string): Promise<boolean> {
    await this.ready();
    const keys = registrationsToRemove(await this.listRegisteredProjects(owner), absPath);
    const remove = this.db.prepare(`DELETE FROM projects WHERE owner_scope = ? AND project_root = ?`);
    let changes = 0;
    for (const key of keys) changes += remove.run(owner.id, key).changes;
    return changes > 0;
  }

  async listRegisteredProjects(owner: OwnerScope): Promise<string[]> {
    await this.ready();
    const rows = this.db
      .prepare(`SELECT project_root FROM projects WHERE owner_scope = ? ORDER BY project_root`)
      .all(owner.id) as { project_root: string }[];
    return rows.map((row) => row.project_root);
  }

  async listRegisteredProjectsAllOwners(): Promise<OwnedRow<string>[]> {
    await this.ready();
    const rows = this.db
      .prepare(`SELECT owner_scope, project_root FROM projects ORDER BY owner_scope, project_root`)
      .all() as { owner_scope: string; project_root: string }[];
    return rows.map((row) => ({ owner: ownerScope(row.owner_scope), row: row.project_root }));
  }

  async upsertTrigger(owner: OwnerScope, input: UpsertTriggerInput): Promise<TriggerRecord> {
    await this.ready();
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO triggers (id, definition_ref, enabled, created_at, updated_at, owner_scope)
         VALUES (@id, @definition_ref, @enabled, @created_at, @updated_at, @owner_scope)
         ON CONFLICT(owner_scope, id) DO UPDATE SET
           definition_ref = @definition_ref,
           enabled = @enabled,
           updated_at = @updated_at`,
      )
      .run({
        owner_scope: owner.id,
        id: input.id,
        definition_ref: input.definitionRef,
        enabled: input.enabled ? 1 : 0,
        created_at: now,
        updated_at: now,
      });
    const record = await this.getTrigger(owner, input.id);
    if (!record) throw new Error(`Trigger not found after upsert: ${input.id}`);
    return record;
  }

  async getTrigger(owner: OwnerScope, id: string): Promise<TriggerRecord | null> {
    await this.ready();
    const row = this.db
      .prepare(
        `SELECT id, definition_ref, enabled, last_fired_at, last_run_id, next_run_at, created_at, updated_at
         FROM triggers WHERE id = ? AND owner_scope = ?`,
      )
      .get(id, owner.id) as TriggerRow | undefined;
    return row ? triggerFromRow(row) : null;
  }

  async listTriggers(owner: OwnerScope): Promise<TriggerRecord[]> {
    await this.ready();
    const rows = this.db
      .prepare(
        `SELECT id, definition_ref, enabled, last_fired_at, last_run_id, next_run_at, created_at, updated_at
         FROM triggers WHERE owner_scope = ? ORDER BY id`,
      )
      .all(owner.id) as TriggerRow[];
    return rows.map(triggerFromRow);
  }

  async recordTriggerFired(owner: OwnerScope, id: string, runId: string): Promise<void> {
    await this.ready();
    const now = new Date().toISOString();
    const apply = this.db.transaction(() => {
      const result = this.db
        .prepare(
          `UPDATE triggers SET last_fired_at = @last_fired_at, last_run_id = @last_run_id, updated_at = @updated_at
           WHERE id = @id AND owner_scope = @owner_scope`,
        )
        .run({ id, owner_scope: owner.id, last_fired_at: now, last_run_id: runId, updated_at: now });
      if (result.changes === 0) {
        throw new Error(`Trigger not found: ${id}`);
      }
      this.db
        .prepare(
          `INSERT INTO trigger_fires (owner_scope, trigger_id, run_id, fired_at)
           VALUES (@owner_scope, @trigger_id, @run_id, @fired_at)`,
        )
        .run({ owner_scope: owner.id, trigger_id: id, run_id: runId, fired_at: now });
    });
    apply();
  }

  async recordTriggerFireFailed(owner: OwnerScope, id: string, failure: { code: string; message: string }): Promise<void> {
    await this.ready();
    this.db
      .prepare(
        `INSERT INTO trigger_fires (owner_scope, trigger_id, run_id, fired_at, error_code, error)
         VALUES (?, ?, NULL, ?, ?, ?)`,
      )
      .run(owner.id, id, new Date().toISOString(), failure.code, failure.message);
  }

  async listTriggerFires(owner: OwnerScope, triggerId: string, limit: number): Promise<TriggerFireRecord[]> {
    await this.ready();
    const rows = this.db
      .prepare(
        `SELECT fired_at, run_id, error_code, error FROM trigger_fires
         WHERE owner_scope = ? AND trigger_id = ?
         ORDER BY fired_at DESC, id DESC
         LIMIT ?`,
      )
      .all(owner.id, triggerId, limit) as Array<{
      fired_at: string;
      run_id: string | null;
      error_code: string | null;
      error: string | null;
    }>;
    return rows.map((row) => ({
      fired_at: row.fired_at,
      run_id: row.run_id,
      ...(row.error_code !== null ? { error_code: row.error_code } : {}),
      ...(row.error !== null ? { error: row.error } : {}),
    }));
  }

  async setTriggerNextRun(owner: OwnerScope, id: string, nextRunAt: string): Promise<void> {
    await this.ready();
    const now = new Date().toISOString();
    const result = this.db
      .prepare(
        `UPDATE triggers SET next_run_at = @next_run_at, updated_at = @updated_at
         WHERE id = @id AND owner_scope = @owner_scope`,
      )
      .run({ id, owner_scope: owner.id, next_run_at: nextRunAt, updated_at: now });
    if (result.changes === 0) {
      throw new Error(`Trigger not found: ${id}`);
    }
  }

  async getTriggerAdapterState(owner: OwnerScope, triggerId: string, key: string): Promise<string | null> {
    const row = await this.getTriggerAdapterStateMeta(owner, triggerId, key);
    return row?.value ?? null;
  }

  async getTriggerAdapterStateMeta(
    owner: OwnerScope,
    triggerId: string,
    key: string,
  ): Promise<{ value: string; updated_at: string } | null> {
    await this.ready();
    const row = this.db
      .prepare(
        `SELECT value, updated_at FROM trigger_adapter_state WHERE owner_scope = ? AND trigger_id = ? AND key = ?`,
      )
      .get(owner.id, triggerId, key) as { value: string; updated_at: string } | undefined;
    return row ?? null;
  }

  async setTriggerAdapterState(owner: OwnerScope, triggerId: string, key: string, value: string): Promise<void> {
    await this.ready();
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO trigger_adapter_state (owner_scope, trigger_id, key, value, updated_at)
         VALUES (@owner_scope, @trigger_id, @key, @value, @updated_at)
         ON CONFLICT(owner_scope, trigger_id, key) DO UPDATE SET
           value = @value,
           updated_at = @updated_at`,
      )
      .run({ owner_scope: owner.id, trigger_id: triggerId, key, value, updated_at: now });
  }

  async readRun(owner: OwnerScope, runId: string): Promise<RunDetail> {
    await this.ready();
    const row = this.getRunRow(owner, runId);
    const dagSnapshot = this.readPipelineDagSnapshotFromRow(row);
    const stages = await this.loadStageSnapshots(owner, runId, dagSnapshot?.stage_ids);
    return projectRunDetail(
      this.runMetaFromRow(row),
      stages,
      row.task_yaml,
      dagSnapshot,
      await this.loadFeedbackLoopHistory(owner, runId),
    );
  }

  async createFeedbackLoop(
    owner: OwnerScope,
    runId: string,
    input: CreateFeedbackLoopInput,
  ): Promise<FeedbackLoopRecord> {
    await this.ready();
    this.getRunRow(owner, runId);
    const now = new Date().toISOString();
    const state = input.state ?? "active";
    this.db
      .prepare(
        `INSERT INTO feedback_loops
          (run_id, loop_id, source_stage_id, source_attempt, policy_json, state,
           current_replay_id, current_replay_number, created_at, updated_at)
         VALUES
          (@run_id, @loop_id, @source_stage_id, @source_attempt, @policy_json, @state,
           NULL, NULL, @created_at, @updated_at)`,
      )
      .run({
        run_id: runId,
        loop_id: input.loop_id,
        source_stage_id: input.source_stage_id,
        source_attempt: input.source_attempt,
        policy_json: JSON.stringify(input.policy),
        state,
        created_at: now,
        updated_at: now,
      });
    return this.getFeedbackLoop(owner, runId, input.loop_id);
  }

  async getFeedbackLoop(owner: OwnerScope, runId: string, loopId: string): Promise<FeedbackLoopRecord> {
    await this.ready();
    this.assertOwnsRun(owner, runId);
    const row = this.db
      .prepare(
        `SELECT run_id, loop_id, source_stage_id, source_attempt, policy_json, state,
                current_replay_id, current_replay_number, deferred_send_back_json,
                created_at, updated_at
         FROM feedback_loops WHERE run_id = ? AND loop_id = ?`,
      )
      .get(runId, loopId) as FeedbackLoopRow | undefined;
    if (!row) {
      throw new Error(`Feedback loop not found: ${runId}/${loopId}`);
    }
    return feedbackLoopFromRow(row);
  }

  async listFeedbackLoops(owner: OwnerScope, runId: string): Promise<FeedbackLoopRecord[]> {
    await this.ready();
    this.getRunRow(owner, runId);
    const rows = this.db
      .prepare(
        `SELECT run_id, loop_id, source_stage_id, source_attempt, policy_json, state,
                current_replay_id, current_replay_number, deferred_send_back_json,
                created_at, updated_at
         FROM feedback_loops WHERE run_id = ? ORDER BY created_at ASC`,
      )
      .all(runId) as FeedbackLoopRow[];
    return rows.map(feedbackLoopFromRow);
  }

  async updateFeedbackLoop(
    owner: OwnerScope,
    runId: string,
    loopId: string,
    patch: FeedbackLoopPatch,
    options?: { expectedState?: FeedbackLoopState },
  ): Promise<boolean> {
    await this.ready();
    this.assertOwnsRun(owner, runId);
    const sets: string[] = ["updated_at = @updated_at"];
    const params: Record<string, unknown> = {
      run_id: runId,
      loop_id: loopId,
      updated_at: new Date().toISOString(),
    };
    if (patch.state !== undefined) {
      sets.push("state = @state");
      params.state = patch.state;
    }
    if (patch.current_replay_id !== undefined) {
      sets.push("current_replay_id = @current_replay_id");
      params.current_replay_id = patch.current_replay_id;
    }
    if (patch.current_replay_number !== undefined) {
      sets.push("current_replay_number = @current_replay_number");
      params.current_replay_number = patch.current_replay_number;
    }
    if (patch.policy !== undefined) {
      sets.push("policy_json = @policy_json");
      params.policy_json = JSON.stringify(patch.policy);
    }
    if (patch.deferred_send_back !== undefined) {
      sets.push("deferred_send_back_json = @deferred_send_back_json");
      params.deferred_send_back_json =
        patch.deferred_send_back === null
          ? null
          : JSON.stringify(patch.deferred_send_back);
    }
    const whereParts = ["run_id = @run_id", "loop_id = @loop_id"];
    if (options?.expectedState !== undefined) {
      whereParts.push("state = @expected_state");
      params.expected_state = options.expectedState;
    }
    const result = this.db
      .prepare(
        `UPDATE feedback_loops SET ${sets.join(", ")}
         WHERE ${whereParts.join(" AND ")}`,
      )
      .run(params);
    if (result.changes === 0) {
      if (options?.expectedState !== undefined) {
        const exists = this.db
          .prepare(
            `SELECT 1 AS ok FROM feedback_loops WHERE run_id = ? AND loop_id = ?`,
          )
          .get(runId, loopId) as { ok: number } | undefined;
        if (exists === undefined) {
          throw new Error(`Feedback loop not found: ${runId}/${loopId}`);
        }
        return false;
      }
      throw new Error(`Feedback loop not found: ${runId}/${loopId}`);
    }
    return true;
  }

  async createFeedbackReplay(
    owner: OwnerScope,
    runId: string,
    input: CreateFeedbackReplayInput,
  ): Promise<FeedbackReplayRecord> {
    await this.ready();
    this.assertOwnsRun(owner, runId);
    await this.getFeedbackLoop(owner, runId, input.loop_id);
    const now = new Date().toISOString();
    const status = input.status ?? "scheduled";
    this.db
      .prepare(
        `INSERT INTO feedback_replays
          (run_id, replay_id, loop_id, source_stage_id, source_attempt, target_stage_id,
           replay_number, max_replays, replay_session, route_stage_ids_json,
           feedback_envelope_json, status, created_at, updated_at)
         VALUES
          (@run_id, @replay_id, @loop_id, @source_stage_id, @source_attempt, @target_stage_id,
           @replay_number, @max_replays, @replay_session, @route_stage_ids_json,
           @feedback_envelope_json, @status, @created_at, @updated_at)`,
      )
      .run({
        run_id: runId,
        replay_id: input.replay_id,
        loop_id: input.loop_id,
        source_stage_id: input.source_stage_id,
        source_attempt: input.source_attempt,
        target_stage_id: input.target_stage_id,
        replay_number: input.replay_number,
        max_replays: input.max_replays,
        replay_session: input.replay_session,
        route_stage_ids_json: JSON.stringify(input.route_stage_ids),
        feedback_envelope_json: JSON.stringify(input.feedback_envelope),
        status,
        created_at: now,
        updated_at: now,
      });
    return this.getFeedbackReplay(owner, runId, input.replay_id);
  }

  async getFeedbackReplay(
    owner: OwnerScope,
    runId: string,
    replayId: string,
  ): Promise<FeedbackReplayRecord> {
    await this.ready();
    this.assertOwnsRun(owner, runId);
    const row = this.db
      .prepare(
        `SELECT run_id, replay_id, loop_id, source_stage_id, source_attempt, target_stage_id,
                replay_number, max_replays, replay_session, route_stage_ids_json,
                feedback_envelope_json, status, created_at, updated_at
         FROM feedback_replays WHERE run_id = ? AND replay_id = ?`,
      )
      .get(runId, replayId) as FeedbackReplayRow | undefined;
    if (!row) {
      throw new Error(`Feedback replay not found: ${runId}/${replayId}`);
    }
    return feedbackReplayFromRow(row);
  }

  async listFeedbackReplays(
    owner: OwnerScope,
    runId: string,
    loopId: string,
  ): Promise<FeedbackReplayRecord[]> {
    await this.ready();
    this.assertOwnsRun(owner, runId);
    await this.getFeedbackLoop(owner, runId, loopId);
    const rows = this.db
      .prepare(
        `SELECT run_id, replay_id, loop_id, source_stage_id, source_attempt, target_stage_id,
                replay_number, max_replays, replay_session, route_stage_ids_json,
                feedback_envelope_json, status, created_at, updated_at
         FROM feedback_replays
         WHERE run_id = ? AND loop_id = ?
         ORDER BY replay_number ASC`,
      )
      .all(runId, loopId) as FeedbackReplayRow[];
    return rows.map(feedbackReplayFromRow);
  }

  async updateFeedbackReplay(
    owner: OwnerScope,
    runId: string,
    replayId: string,
    patch: FeedbackReplayPatch,
  ): Promise<void> {
    await this.ready();
    this.assertOwnsRun(owner, runId);
    const sets: string[] = ["updated_at = @updated_at"];
    const params: Record<string, unknown> = {
      run_id: runId,
      replay_id: replayId,
      updated_at: new Date().toISOString(),
    };
    if (patch.status !== undefined) {
      sets.push("status = @status");
      params.status = patch.status;
    }
    const result = this.db
      .prepare(
        `UPDATE feedback_replays SET ${sets.join(", ")}
         WHERE run_id = @run_id AND replay_id = @replay_id`,
      )
      .run(params);
    if (result.changes === 0) {
      throw new Error(`Feedback replay not found: ${runId}/${replayId}`);
    }
  }

  async createFeedbackReplayStagePass(
    owner: OwnerScope,
    runId: string,
    input: CreateFeedbackReplayStagePassInput,
  ): Promise<FeedbackReplayStagePassRecord> {
    await this.ready();
    this.assertOwnsRun(owner, runId);
    await this.getFeedbackReplay(owner, runId, input.replay_id);
    const status = input.status ?? "pending";
    this.db
      .prepare(
        `INSERT INTO feedback_replay_stage_passes
          (run_id, replay_id, stage_id, stage_attempt, session_origin_attempt,
           session_mode, status, started_at, finished_at, emitted_envelope_json)
         VALUES
          (@run_id, @replay_id, @stage_id, @stage_attempt, @session_origin_attempt,
           @session_mode, @status, @started_at, @finished_at, @emitted_envelope_json)`,
      )
      .run({
        run_id: runId,
        replay_id: input.replay_id,
        stage_id: input.stage_id,
        stage_attempt: input.stage_attempt,
        session_origin_attempt: input.session_origin_attempt ?? null,
        session_mode: input.session_mode,
        status,
        started_at: input.started_at ?? null,
        finished_at: input.finished_at ?? null,
        emitted_envelope_json:
          input.emitted_envelope !== undefined
            ? JSON.stringify(input.emitted_envelope)
            : null,
      });
    const row = this.db
      .prepare(
        `SELECT run_id, replay_id, stage_id, stage_attempt, session_origin_attempt,
                session_mode, status, started_at, finished_at, emitted_envelope_json
         FROM feedback_replay_stage_passes
         WHERE run_id = ? AND replay_id = ? AND stage_id = ?`,
      )
      .get(runId, input.replay_id, input.stage_id) as FeedbackReplayStagePassRow;
    return feedbackReplayStagePassFromRow(row);
  }

  async listFeedbackReplayStagePasses(
    owner: OwnerScope,
    runId: string,
    replayId: string,
  ): Promise<FeedbackReplayStagePassRecord[]> {
    await this.ready();
    this.assertOwnsRun(owner, runId);
    await this.getFeedbackReplay(owner, runId, replayId);
    const rows = this.db
      .prepare(
        `SELECT run_id, replay_id, stage_id, stage_attempt, session_origin_attempt,
                session_mode, status, started_at, finished_at, emitted_envelope_json
         FROM feedback_replay_stage_passes
         WHERE run_id = ? AND replay_id = ?
         ORDER BY stage_id ASC`,
      )
      .all(runId, replayId) as FeedbackReplayStagePassRow[];
    return rows.map(feedbackReplayStagePassFromRow);
  }

  async updateFeedbackReplayStagePass(
    owner: OwnerScope,
    runId: string,
    replayId: string,
    stageId: string,
    patch: FeedbackReplayStagePassPatch,
  ): Promise<void> {
    await this.ready();
    this.assertOwnsRun(owner, runId);
    const sets: string[] = [];
    const params: Record<string, unknown> = {
      run_id: runId,
      replay_id: replayId,
      stage_id: stageId,
    };
    if (patch.status !== undefined) {
      sets.push("status = @status");
      params.status = patch.status;
    }
    if (patch.stage_attempt !== undefined) {
      sets.push("stage_attempt = @stage_attempt");
      params.stage_attempt = patch.stage_attempt;
    }
    if (patch.started_at !== undefined) {
      sets.push("started_at = @started_at");
      params.started_at = patch.started_at;
    }
    if (patch.finished_at !== undefined) {
      sets.push("finished_at = @finished_at");
      params.finished_at = patch.finished_at;
    }
    if (patch.emitted_envelope !== undefined) {
      sets.push("emitted_envelope_json = @emitted_envelope_json");
      params.emitted_envelope_json =
        patch.emitted_envelope === null
          ? null
          : JSON.stringify(patch.emitted_envelope);
    }
    if (sets.length === 0) return;
    const result = this.db
      .prepare(
        `UPDATE feedback_replay_stage_passes SET ${sets.join(", ")}
         WHERE run_id = @run_id AND replay_id = @replay_id AND stage_id = @stage_id`,
      )
      .run(params);
    if (result.changes === 0) {
      throw new Error(
        `Feedback replay stage pass not found: ${runId}/${replayId}/${stageId}`,
      );
    }
  }

  async createForkGeneration(
    owner: OwnerScope,
    runId: string,
    input: CreateForkGenerationInput,
  ): Promise<ForkGenerationRecord> {
    await this.ready();
    this.getRunRow(owner, runId);
    if (input.replay_id !== undefined) {
      await this.getFeedbackReplay(owner, runId, input.replay_id);
    }
    const now = new Date().toISOString();
    const status = input.status ?? "active";
    this.db
      .prepare(
        `INSERT INTO fork_generations
          (run_id, generation_id, replay_id, fork_parent_stage_id, generation_number,
           clone_stage_ids_json, status, created_at, updated_at)
         VALUES
          (@run_id, @generation_id, @replay_id, @fork_parent_stage_id, @generation_number,
           @clone_stage_ids_json, @status, @created_at, @updated_at)`,
      )
      .run({
        run_id: runId,
        generation_id: input.generation_id,
        replay_id: input.replay_id ?? null,
        fork_parent_stage_id: input.fork_parent_stage_id,
        generation_number: input.generation_number,
        clone_stage_ids_json: JSON.stringify(input.clone_stage_ids),
        status,
        created_at: now,
        updated_at: now,
      });
    const row = this.db
      .prepare(
        `SELECT run_id, generation_id, replay_id, fork_parent_stage_id, generation_number,
                clone_stage_ids_json, status, created_at, updated_at
         FROM fork_generations WHERE run_id = ? AND generation_id = ?`,
      )
      .get(runId, input.generation_id) as ForkGenerationRow;
    return forkGenerationFromRow(row);
  }

  async listForkGenerations(
    owner: OwnerScope,
    runId: string,
    options?: { replayId?: string; forkParentStageId?: string },
  ): Promise<ForkGenerationRecord[]> {
    await this.ready();
    this.getRunRow(owner, runId);
    const clauses = ["run_id = ?"];
    const params: unknown[] = [runId];
    if (options?.replayId !== undefined) {
      clauses.push("replay_id = ?");
      params.push(options.replayId);
    }
    if (options?.forkParentStageId !== undefined) {
      clauses.push("fork_parent_stage_id = ?");
      params.push(options.forkParentStageId);
    }
    const rows = this.db
      .prepare(
        `SELECT run_id, generation_id, replay_id, fork_parent_stage_id, generation_number,
                clone_stage_ids_json, status, created_at, updated_at
         FROM fork_generations
         WHERE ${clauses.join(" AND ")}
         ORDER BY created_at ASC`,
      )
      .all(...params) as ForkGenerationRow[];
    return rows.map(forkGenerationFromRow);
  }

  async updateForkGeneration(
    owner: OwnerScope,
    runId: string,
    generationId: string,
    patch: ForkGenerationPatch,
  ): Promise<void> {
    await this.ready();
    this.assertOwnsRun(owner, runId);
    const sets: string[] = ["updated_at = @updated_at"];
    const params: Record<string, unknown> = {
      run_id: runId,
      generation_id: generationId,
      updated_at: new Date().toISOString(),
    };
    if (patch.status !== undefined) {
      sets.push("status = @status");
      params.status = patch.status;
    }
    const result = this.db
      .prepare(
        `UPDATE fork_generations SET ${sets.join(", ")}
         WHERE run_id = @run_id AND generation_id = @generation_id`,
      )
      .run(params);
    if (result.changes === 0) {
      throw new Error(`Fork generation not found: ${runId}/${generationId}`);
    }
  }

  private async loadFeedbackLoopHistory(owner: OwnerScope, runId: string): Promise<FeedbackProjectionInput> {
    const loops = await this.listFeedbackLoops(owner, runId);
    const replays = (
      await Promise.all(loops.map((loop) => this.listFeedbackReplays(owner, runId, loop.loop_id)))
    ).flat();
    const stagePasses = (
      await Promise.all(
        replays.map((replay) => this.listFeedbackReplayStagePasses(owner, runId, replay.replay_id)),
      )
    ).flat();
    return projectFeedbackHistory({
      loops,
      replays,
      stagePasses,
      forkGenerations: await this.listForkGenerations(owner, runId),
    });
  }

  private readPipelineDagSnapshotFromRow(row: RunRow) {
    if (!row.pipeline_dag_json) return null;
    return parsePipelineDagSnapshot(JSON.parse(row.pipeline_dag_json));
  }

  private runMetaFromRow(row: RunRow): RunMeta {
    const pipeline_dag = this.readPipelineDagSnapshotFromRow(row);
    return {
      run_id: row.run_id,
      pipeline_id: row.pipeline_id,
      created_at: row.created_at,
      status: row.status as RunStatus,
      task_id: row.task_id ?? undefined,
      updated_at: row.updated_at,
      ...(row.checkout_root != null ? { checkout_root: row.checkout_root } : {}),
      ...(row.git_sha != null ? { git_sha: row.git_sha } : {}),
      ...(row.ci_pr_url != null ? { ci_pr_url: row.ci_pr_url } : {}),
      ...(row.ci_job_url != null ? { ci_job_url: row.ci_job_url } : {}),
      ...(row.pipeline_path != null ? { pipeline_path: row.pipeline_path } : {}),
      ...(row.task_path != null ? { task_path: row.task_path } : {}),
      ...(row.project_root != null ? { project_root: row.project_root } : {}),
      ...(row.repository != null ? { repository: row.repository } : {}),
      ...(row.ref != null ? { ref: row.ref } : {}),
      ...(row.resolved_sha != null ? { resolved_sha: row.resolved_sha } : {}),
      ...(row.run_branch != null ? { run_branch: row.run_branch } : {}),
      ...(row.git_author_name != null
        ? { git_author_name: row.git_author_name }
        : {}),
      ...(row.git_author_email != null
        ? { git_author_email: row.git_author_email }
        : {}),
      ...(row.cancel_reason != null ? { cancel_reason: row.cancel_reason } : {}),
      ...(row.finished_at != null ? { finished_at: row.finished_at } : {}),
      ...(row.slimmed_at != null ? { slimmed_at: row.slimmed_at } : {}),
      ...(row.disk_bytes != null ? { disk_bytes: row.disk_bytes } : {}),
      ...(row.disk_measured_at != null
        ? { disk_measured_at: row.disk_measured_at }
        : {}),
      ...(row.config_origins_json
        ? {
            config_origins: JSON.parse(
              row.config_origins_json,
            ) as ConfigOriginRecord[],
          }
        : {}),
      ...(row.pipeline_source === "inline" || row.pipeline_source === "path"
        ? { pipeline_source: row.pipeline_source }
        : {}),
      ...(row.caller_id != null ? { caller_id: row.caller_id } : {}),
      engine: row.engine === "next" ? "next" : "current",
      ...(row.origin === "eval" ? { origin: "eval" as const } : {}),
      ...(row.run_manifest
        ? { run_manifest: JSON.parse(row.run_manifest) as unknown }
        : {}),
      ...(row.skip_gates != null ? { skip_gates: row.skip_gates !== 0 } : {}),
      ownerScope: row.owner_scope,
      ...(row.catalog_revision != null ? { catalog_revision: row.catalog_revision } : {}),
      ...(pipeline_dag ? { pipeline_dag } : {}),
      ...(row.pipeline_body
        ? {
            inline_pipeline: JSON.parse(
              row.pipeline_body,
            ) as InlinePipelineDefinition,
          }
        : {}),
    };
  }

  /** The run's row when `owner` started it; another owner's run is `Run not found`, like a missing one. */
  private getRunRow(owner: OwnerScope, runId: string): RunRow {
    const row = this.db
      .prepare(
        `SELECT run_id, pipeline_id, task_id, task_yaml, status, created_at, updated_at, checkout_root, pipeline_dag_json, git_sha, ci_pr_url, ci_job_url, pipeline_path, task_path, project_root, repository, ref, resolved_sha, run_branch, git_author_name, git_author_email, cancel_reason, finished_at, slimmed_at, disk_bytes, disk_measured_at, config_origins_json, pipeline_source, pipeline_body, caller_id, origin, run_manifest, skip_gates, owner_scope, catalog_revision, engine
         FROM runs WHERE run_id = ? AND owner_scope = ?`,
      )
      .get(runId, owner.id) as RunRow | undefined;
    if (!row) throw new Error(runNotFoundMessage(runId));
    return row;
  }

  private ownsRun(owner: OwnerScope, runId: string): boolean {
    return this.db.prepare(`SELECT 1 FROM runs WHERE run_id = ? AND owner_scope = ?`).get(runId, owner.id) !== undefined;
  }

  private assertOwnsRun(owner: OwnerScope, runId: string): void {
    if (!this.ownsRun(owner, runId)) throw new Error(runNotFoundMessage(runId));
  }

  private loadEvents(
    runId: string,
    stageId: string,
    attempt?: number,
  ): StageLogEvent[] {
    const rows = attempt
      ? (this.db
          .prepare(
            `SELECT at, event, payload_json FROM stage_events
             WHERE run_id = ? AND stage_id = ? AND attempt = ?
             ORDER BY id ASC`,
          )
          .all(runId, stageId, attempt) as EventRow[])
      : (this.db
          .prepare(
            `SELECT at, event, payload_json FROM stage_events
             WHERE run_id = ? AND stage_id = ?
             ORDER BY id ASC`,
          )
          .all(runId, stageId) as EventRow[]);

    return rows.map((row) => {
      const payload = row.payload_json
        ? (JSON.parse(row.payload_json) as Record<string, unknown>)
        : {};
      return { event: row.event, at: row.at, ...payload } as StageLogEvent;
    });
  }

  private async loadStageSnapshots(
    owner: OwnerScope,
    runId: string,
    stageIds?: string[],
  ): Promise<StageSnapshot[]> {
    const workspaceDir = this.getWorkspaceDir(runId);
    const rows = this.db
      .prepare(
        `SELECT stage_id FROM stages WHERE run_id = ? ORDER BY stage_id ASC`,
      )
      .all(runId) as { stage_id: string }[];

    const ids =
      stageIds?.length
        ? stageIds
        : rows.map((row) => row.stage_id);

    const snapshots = await Promise.all(
      ids.map((stageId) =>
        buildStageSnapshotFromStore(this, owner, runId, stageId, workspaceDir),
      ),
    );

    if (stageIds?.length) {
      return orderStageSnapshots(stageIds, snapshots);
    }
    return snapshots;
  }
}

export function openSqliteRunStore(storeRoot: string): SqliteRunStore {
  return new SqliteRunStore(storeRoot);
}
