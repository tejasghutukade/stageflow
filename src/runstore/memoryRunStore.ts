import { statSync } from "node:fs";
import { MemoryEvalStore } from "../evals/memoryStore.js";
import type { EvalStorePort } from "../evals/storePort.js";
import { MemoryFunctionStore } from "../functions/memoryStore.js";
import { MemoryA2aStore } from "../a2a/memoryStore.js";
import type { A2aStorePort } from "../a2a/storePort.js";
import type { FunctionStorePort } from "../functions/storePort.js";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import type { StageLogLine } from "../agent/activity.js";
import { MemoryRevisionStore } from "../catalog/memoryRevisionStore.js";
import { ownerScope, type OwnerScope } from "../owner/ownerScope.js";
import type { RevisionStore } from "../catalog/revisionStore.js";
import type { StageEnvelope } from "../types/envelope.js";
import type { InlinePipelineDefinition } from "../types/pipeline.js";
import type { OverviewRunRow } from "./overviewSummary.js";
import { normalizeCatalogPath, normalizeProjectRoot, registrationsToRemove } from "./normalizeCatalogPath.js";
import { newRunId } from "./runId.js";
import { parsePipelineDagSnapshot } from "./pipelineDagSnapshot.js";
import {
  binary,
  orderStageSnapshots,
  projectFeedbackHistory,
  projectRunDetail,
  projectRunSummary,
  type FeedbackProjectionInput,
} from "./runProjection.js";
import { nextFinishedAt } from "./runStatusClock.js";
import type { ArtifactExpiredReason } from "../artifacts/record.js";
import type { ArtifactStorePort } from "../artifacts/storePort.js";
import { expireIndexedRun, logArtifactIndexFailure } from "./artifactRetention.js";
import { stampIndexedExpiresAt } from "./indexedExpiry.js";
import { buildStageSnapshotFromStore } from "./stageSnapshot.js";
import { RunSubmissionExistsError, type RunSubmissionRecord } from "./submission.js";
import type {
  ConfigOriginRecord,
  CreateFeedbackLoopInput,
  CreateFeedbackReplayInput,
  CreateFeedbackReplayStagePassInput,
  CreateForkGenerationInput,
  CreateRunInput,
  CreatedRun,
  FeedbackLoopPatch,
  FeedbackLoopRecord,
  FeedbackLoopState,
  FeedbackReplayPatch,
  FeedbackReplayRecord,
  FeedbackReplayStagePassPatch,
  FeedbackReplayStagePassRecord,
  ForkGenerationPatch,
  ForkGenerationRecord,
  ListRunStatsFilter,
  ListRunsFilter,
  RunDetail,
  RunIdentity,
  RunMeta,
  RunPipelineDagSnapshot,
  RunStatRow,
  RunStatus,
  RunStore,
  RunSummary,
  StageExecution,
  StageExecutionPatch,
  StageLogEvent,
  StageSnapshot,
  TriggerFireRecord,
  TriggerRecord,
  UpsertTriggerInput,
  VerificationCheckResult,
  VerificationCheckResultPatch,
  OwnedRow,
} from "./port.js";

/**
 * In-memory `RunStore` for the conformance suite and tests. It keeps the run,
 * stage, attempt, feedback-loop, fork and trigger rows that `SqliteRunStore`
 * keeps and projects them with the same helpers. It writes nothing to disk:
 * `getWorkspaceDir` returns a path that is never created, so stages list no
 * artifacts. `ensureProject` reads the disk to check the folder exists, as
 * SQLite's does. Eval rows live in a `MemoryEvalStore` (`evals`). The store
 * holds no artifact index: with an artifact store given (`setArtifactStore`),
 * run expiry and `markIndexedArtifactsExpired` write to it; otherwise the
 * artifact index methods do nothing.
 */

type RunRecord = {
  run_id: string;
  dispatch_key: string | null;
  pipeline_id: string;
  task_id: string | null;
  task_yaml: string;
  status: RunStatus;
  created_at: string;
  updated_at: string;
  checkout_root: string | null;
  pipeline_dag: RunPipelineDagSnapshot | null;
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
  config_origins: ConfigOriginRecord[] | null;
  pipeline_source: "inline" | "path" | null;
  pipeline_body: string | null;
  caller_id: string | null;
  origin: string | null;
  run_manifest: unknown;
  skip_gates: boolean | null;
  owner_scope: string;
  catalog_revision: string | null;
  engine: "current" | "next";
  /** Insertion order, so equal timestamps sort the way rows were written. */
  seq: number;
};

type StageRecord = { envelope: StageEnvelope | null };

type EventRecord = { attempt: number; event: StageLogEvent };

type TriggerFire = {
  owner_scope: string;
  trigger_id: string;
  run_id: string | null;
  fired_at: string;
  error_code?: string;
  error?: string;
  seq: number;
};

/** A map key that keeps one owner's ids apart from another's. */
function ownerKey(owner: OwnerScope, id: string): string {
  return `${owner.id}\0${id}`;
}

function notFound(what: string, id: string): Error {
  return new Error(`${what} not found: ${id}`);
}

function clone<T>(value: T): T {
  return value === undefined ? value : structuredClone(value);
}

/** Byte-order string compare, as SQLite's default BINARY collation sorts `ORDER BY`. */
function newestFirst<T extends { created_at: string; seq: number }>(a: T, b: T): number {
  return binary(b.created_at, a.created_at) || b.seq - a.seq;
}

function oldestFirst<T extends { created_at: string; seq: number }>(a: T, b: T): number {
  return binary(a.created_at, b.created_at) || a.seq - b.seq;
}

export class MemoryRunStore implements RunStore {
  readonly revisions: RevisionStore;
  readonly evals: EvalStorePort;
  readonly functions: FunctionStorePort;
  readonly a2a: A2aStorePort;
  private readonly workspaceRoot: string;
  private seq = 0;
  private readonly runs = new Map<string, RunRecord>();
  private readonly submissions = new Map<string, RunSubmissionRecord>();
  /** run → stage → row; a stage row exists once a workspace, event or envelope names it. */
  private readonly stages = new Map<string, Map<string, StageRecord>>();
  private readonly events = new Map<string, EventRecord[]>();
  private readonly executions = new Map<string, StageExecution[]>();
  private readonly checks = new Map<string, VerificationCheckResult[]>();
  private readonly loops = new Map<string, Array<FeedbackLoopRecord & { seq: number }>>();
  private readonly replays = new Map<string, Array<FeedbackReplayRecord & { seq: number }>>();
  private readonly passes = new Map<string, FeedbackReplayStagePassRecord[]>();
  private readonly forks = new Map<string, Array<ForkGenerationRecord & { seq: number }>>();
  private readonly projects = new Set<string>();
  private readonly triggers = new Map<string, TriggerRecord>();
  private readonly fires: TriggerFire[] = [];
  private readonly adapterState = new Map<string, { value: string; updated_at: string }>();
  private artifactStore: ArtifactStorePort | undefined;

  constructor(options?: {
    workspaceRoot?: string;
    revisions?: RevisionStore;
    evals?: EvalStorePort;
    functions?: FunctionStorePort;
    a2a?: A2aStorePort;
  }) {
    this.workspaceRoot =
      options?.workspaceRoot ?? path.join(tmpdir(), `stageflow-memory-runs-${randomBytes(4).toString("hex")}`);
    this.revisions = options?.revisions ?? new MemoryRevisionStore();
    this.evals = options?.evals ?? new MemoryEvalStore();
    this.functions = options?.functions ?? new MemoryFunctionStore();
    this.a2a = options?.a2a ?? new MemoryA2aStore();
  }

  async close(): Promise<void> {}

  /** The run's owner, or undefined when there is no such run. Pairs a `MemoryRunEventStore` with this store. */
  ownerOf(runId: string): OwnerScope | undefined {
    const run = this.runs.get(runId);
    return run === undefined ? undefined : ownerScope(run.owner_scope);
  }

  async snapshotInto(): Promise<{ userVersion: number }> {
    throw new Error("MemoryRunStore cannot snapshot: only SqliteRunStore implements snapshotInto");
  }

  getWorkspaceDir(runId: string): string {
    return path.join(this.workspaceRoot, "runs", runId);
  }

  // ---- runs ----

  async createRun(input: CreateRunInput): Promise<CreatedRun> {
    // Look up and insert with no await in between, so concurrent calls with
    // one dispatch key create a single run, as SQLite's ON CONFLICT does.
    if (input.dispatchKey) {
      const existing = this.runByDispatchKey(input.owner, input.dispatchKey);
      if (existing) return existing;
    }
    if (input.submission) {
      const existing = this.submissions.get(ownerKey(input.owner, input.submission.key));
      if (existing) throw new RunSubmissionExistsError({ ...existing });
    }
    const runId = input.runId ?? newRunId();
    if (this.runs.has(runId)) throw new Error(`Run already exists: ${runId}`);
    const now = new Date().toISOString();
    const pipelinePath = input.pipelinePath ? normalizeCatalogPath(input.pipelinePath) : null;
    const pipelineBody =
      input.pipelineBody ?? (input.inlinePipeline !== undefined ? JSON.stringify(input.inlinePipeline) : null);
    this.runs.set(runId, {
      run_id: runId,
      dispatch_key: input.dispatchKey ?? null,
      pipeline_id: input.pipelineId,
      task_id: input.taskId ?? null,
      task_yaml: input.taskYaml,
      status: input.status ?? "running",
      created_at: now,
      updated_at: now,
      checkout_root: input.checkoutRoot ?? null,
      pipeline_dag: input.pipelineDag ? clone(input.pipelineDag) : null,
      git_sha: input.gitSha ?? null,
      ci_pr_url: input.ciPrUrl ?? null,
      ci_job_url: input.ciJobUrl ?? null,
      pipeline_path: pipelinePath,
      task_path: input.taskPath ? normalizeCatalogPath(input.taskPath) : null,
      project_root: input.projectRoot ? normalizeCatalogPath(input.projectRoot) : null,
      repository: input.repository ?? null,
      ref: input.ref ?? null,
      resolved_sha: input.resolvedSha ?? null,
      run_branch: input.runBranch ?? null,
      git_author_name: input.gitAuthorName ?? null,
      git_author_email: input.gitAuthorEmail ?? null,
      cancel_reason: null,
      finished_at: null,
      slimmed_at: null,
      disk_bytes: null,
      disk_measured_at: null,
      config_origins: null,
      pipeline_source: input.pipelineSource ?? (pipelineBody != null && pipelinePath == null ? "inline" : null),
      pipeline_body: pipelineBody,
      caller_id: input.callerId ?? null,
      origin: input.origin ?? null,
      run_manifest: input.runManifest !== undefined ? clone(input.runManifest) : null,
      skip_gates: input.skipGates ?? null,
      owner_scope: input.owner.id,
      catalog_revision: input.catalogRevision ?? null,
      engine: input.engine ?? "current",
      seq: this.seq++,
    });
    if (input.submission) {
      this.submissions.set(ownerKey(input.owner, input.submission.key), {
        key: input.submission.key,
        requestHash: input.submission.requestHash,
        runId,
      });
    }
    return { runId, workspaceDir: this.getWorkspaceDir(runId), ...(input.dispatchKey ? { created: true } : {}) };
  }

  async findRunByDispatchKey(owner: OwnerScope, dispatchKey: string): Promise<CreatedRun | undefined> {
    return this.runByDispatchKey(owner, dispatchKey);
  }

  private runByDispatchKey(owner: OwnerScope, dispatchKey: string): CreatedRun | undefined {
    for (const run of this.runs.values()) {
      if (run.dispatch_key === dispatchKey && run.owner_scope === owner.id) {
        return { runId: run.run_id, workspaceDir: this.getWorkspaceDir(run.run_id), created: false };
      }
    }
    return undefined;
  }

  async getRunBySubmission(owner: OwnerScope, key: string): Promise<RunSubmissionRecord | null> {
    const row = this.submissions.get(ownerKey(owner, key));
    return row ? { ...row } : null;
  }

  private run(runId: string): RunRecord {
    const run = this.runs.get(runId);
    if (!run) throw notFound("Run", runId);
    return run;
  }

  private ownsRun(owner: OwnerScope, runId: string): boolean {
    return this.runs.get(runId)?.owner_scope === owner.id;
  }

  /** Another owner's run is `Run not found`, like a missing one. */
  private assertOwnsRun(owner: OwnerScope, runId: string): void {
    if (!this.ownsRun(owner, runId)) throw notFound("Run", runId);
  }

  setArtifactStore(artifacts: ArtifactStorePort | undefined): void {
    this.artifactStore = artifacts;
  }

  private async applyStatus(owner: OwnerScope, run: RunRecord, status: RunStatus): Promise<void> {
    const now = new Date().toISOString();
    const decision = nextFinishedAt({ nextStatus: status, currentFinishedAt: run.finished_at, now });
    run.status = status;
    run.updated_at = now;
    if (decision.action === "clear") run.finished_at = null;
    if (decision.action !== "stamp") return;
    run.finished_at = decision.finishedAt;
    if (this.artifactStore === undefined) return;
    try {
      await stampIndexedExpiresAt(this.artifactStore, owner, run.run_id, status, decision.finishedAt);
    } catch (error) {
      logArtifactIndexFailure(`updateRunStatus ${run.run_id}`, error);
    }
  }

  async updateRunStatus(owner: OwnerScope, runId: string, status: RunStatus): Promise<void> {
    this.assertOwnsRun(owner, runId);
    await this.applyStatus(owner, this.run(runId), status);
  }

  async tryUpdateRunStatus(owner: OwnerScope, runId: string, status: RunStatus, expectedStatus: RunStatus): Promise<boolean> {
    this.assertOwnsRun(owner, runId);
    const run = this.run(runId);
    if (run.status !== expectedStatus) return false;
    await this.applyStatus(owner, run, status);
    return true;
  }

  async patchRunWorkspaceBinding(
    owner: OwnerScope,
    runId: string,
    patch: { checkoutRoot?: string; repository?: string; ref?: string; resolvedSha?: string; runBranch?: string },
  ): Promise<void> {
    const fields: Array<[keyof RunRecord, string | undefined]> = [
      ["checkout_root", patch.checkoutRoot],
      ["repository", patch.repository],
      ["ref", patch.ref],
      ["resolved_sha", patch.resolvedSha],
      ["run_branch", patch.runBranch],
    ];
    const set = fields.filter(([, value]) => value !== undefined);
    if (set.length === 0) return;
    this.assertOwnsRun(owner, runId);
    const run = this.run(runId);
    for (const [key, value] of set) (run as Record<string, unknown>)[key] = value;
    run.updated_at = new Date().toISOString();
  }

  async appendConfigOrigins(owner: OwnerScope, runId: string, origins: ConfigOriginRecord[]): Promise<void> {
    if (origins.length === 0) return;
    this.assertOwnsRun(owner, runId);
    const run = this.run(runId);
    const existing = run.config_origins ?? [];
    const keyOf = (o: ConfigOriginRecord) => `${o.name}\0${o.origin}\0${o.path ?? ""}`;
    const seen = new Set(existing.map(keyOf));
    const merged = [...existing];
    for (const origin of origins) {
      const key = keyOf(origin);
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(clone(origin));
    }
    if (merged.length === existing.length) return;
    run.config_origins = merged;
    run.updated_at = new Date().toISOString();
  }

  async setCancelReason(owner: OwnerScope, runId: string, reason: string): Promise<void> {
    this.assertOwnsRun(owner, runId);
    const run = this.run(runId);
    run.cancel_reason = reason;
    run.updated_at = new Date().toISOString();
  }

  async setRunDiskUsage(owner: OwnerScope, runId: string, diskBytes: number, measuredAt: string): Promise<void> {
    this.assertOwnsRun(owner, runId);
    const run = this.run(runId);
    run.disk_bytes = diskBytes;
    run.disk_measured_at = measuredAt;
  }

  async setSlimmedAt(owner: OwnerScope, runId: string, slimmedAt: string): Promise<void> {
    this.assertOwnsRun(owner, runId);
    this.run(runId).slimmed_at = slimmedAt;
  }

  async markIndexedArtifactsExpired(owner: OwnerScope, runId: string, reason: ArtifactExpiredReason, now: string): Promise<void> {
    if (this.artifactStore === undefined || !this.ownsRun(owner, runId)) return;
    await expireIndexedRun(this.artifactStore, owner, runId, reason, now);
  }

  async markSlimmedIndexedArtifacts(owner: OwnerScope, runId: string): Promise<string[]> {
    this.assertOwnsRun(owner, runId);
    return [];
  }

  async restorePresentSlimmedIndexedArtifacts(owner: OwnerScope, runId: string): Promise<void> {
    this.assertOwnsRun(owner, runId);
  }

  async repairMissingIndexedArtifacts(_owner: OwnerScope, _now: string, _limit?: number): Promise<void> {}

  async deleteRun(owner: OwnerScope, runId: string): Promise<void> {
    this.assertOwnsRun(owner, runId);
    this.run(runId);
    this.runs.delete(runId);
    for (const [key, row] of this.submissions) if (row.runId === runId) this.submissions.delete(key);
    this.stages.delete(runId);
    for (const map of [this.events, this.executions, this.checks, this.passes] as Map<string, unknown>[]) {
      for (const key of [...map.keys()]) if (key.startsWith(`${runId}\0`)) map.delete(key);
    }
    this.loops.delete(runId);
    this.replays.delete(runId);
    this.forks.delete(runId);
  }

  async updatePipelineDag(owner: OwnerScope, runId: string, dag: RunPipelineDagSnapshot): Promise<void> {
    this.assertOwnsRun(owner, runId);
    const run = this.run(runId);
    run.pipeline_dag = clone(dag);
    run.updated_at = new Date().toISOString();
  }

  async readRunMeta(owner: OwnerScope, runId: string): Promise<RunMeta> {
    this.assertOwnsRun(owner, runId);
    return this.meta(this.run(runId));
  }

  async readRunOwnerAllOwners(runId: string): Promise<OwnerScope | undefined> {
    return this.ownerOf(runId);
  }

  async readRunIdentity(owner: OwnerScope, runId: string): Promise<RunIdentity | undefined> {
    const run = this.runs.get(runId);
    if (!run || run.owner_scope !== owner.id) return undefined;
    return {
      pipelineId: run.pipeline_id,
      projectRoot: run.project_root,
      status: run.status,
      finishedAt: run.finished_at,
      origin: run.origin,
    };
  }

  async readRunOrigin(owner: OwnerScope, runId: string): Promise<string | null> {
    if (!this.ownsRun(owner, runId)) return null;
    return this.runs.get(runId)?.origin ?? null;
  }

  async readTaskYaml(owner: OwnerScope, runId: string): Promise<string> {
    this.assertOwnsRun(owner, runId);
    return this.run(runId).task_yaml;
  }

  async readPipelineBody(owner: OwnerScope, runId: string): Promise<string | null> {
    this.assertOwnsRun(owner, runId);
    return this.run(runId).pipeline_body;
  }

  async updateRunManifest(owner: OwnerScope, runId: string, manifest: unknown): Promise<void> {
    this.assertOwnsRun(owner, runId);
    const run = this.run(runId);
    run.run_manifest = manifest === null || manifest === undefined ? null : clone(manifest);
    run.updated_at = new Date().toISOString();
  }

  private meta(run: RunRecord): RunMeta {
    const dag = run.pipeline_dag ? parsePipelineDagSnapshot(clone(run.pipeline_dag)) : null;
    const optional = <K extends string, V>(key: K, value: V | null): { [P in K]?: V } =>
      (value != null ? { [key]: value } : {}) as { [P in K]?: V };
    return {
      run_id: run.run_id,
      pipeline_id: run.pipeline_id,
      created_at: run.created_at,
      status: run.status,
      task_id: run.task_id ?? undefined,
      updated_at: run.updated_at,
      ...optional("checkout_root", run.checkout_root),
      ...optional("git_sha", run.git_sha),
      ...optional("ci_pr_url", run.ci_pr_url),
      ...optional("ci_job_url", run.ci_job_url),
      ...optional("pipeline_path", run.pipeline_path),
      ...optional("task_path", run.task_path),
      ...optional("project_root", run.project_root),
      ...optional("repository", run.repository),
      ...optional("ref", run.ref),
      ...optional("resolved_sha", run.resolved_sha),
      ...optional("run_branch", run.run_branch),
      ...optional("git_author_name", run.git_author_name),
      ...optional("git_author_email", run.git_author_email),
      ...optional("cancel_reason", run.cancel_reason),
      ...optional("finished_at", run.finished_at),
      ...optional("slimmed_at", run.slimmed_at),
      ...optional("disk_bytes", run.disk_bytes),
      ...optional("disk_measured_at", run.disk_measured_at),
      ...(run.config_origins ? { config_origins: clone(run.config_origins) } : {}),
      ...optional("pipeline_source", run.pipeline_source),
      ...optional("caller_id", run.caller_id),
      engine: run.engine,
      ...(run.origin === "eval" ? { origin: "eval" as const } : {}),
      ...(run.run_manifest != null ? { run_manifest: clone(run.run_manifest) } : {}),
      ...optional("skip_gates", run.skip_gates),
      ownerScope: run.owner_scope,
      ...optional("catalog_revision", run.catalog_revision),
      ...(dag ? { pipeline_dag: dag } : {}),
      ...(run.pipeline_body
        ? { inline_pipeline: JSON.parse(run.pipeline_body) as InlinePipelineDefinition }
        : {}),
    };
  }

  // ---- stages and attempts ----

  private stageKey(runId: string, stageId: string): string {
    return `${runId}\0${stageId}`;
  }

  private stageRow(runId: string, stageId: string): StageRecord {
    let byStage = this.stages.get(runId);
    if (!byStage) {
      byStage = new Map();
      this.stages.set(runId, byStage);
    }
    let row = byStage.get(stageId);
    if (!row) {
      row = { envelope: null };
      byStage.set(stageId, row);
    }
    return row;
  }

  async ensureStageWorkspace(owner: OwnerScope, runId: string, stageId: string): Promise<void> {
    this.assertOwnsRun(owner, runId);
    this.run(runId);
    this.stageRow(runId, stageId);
  }

  async ensureAttemptWorkspace(owner: OwnerScope, runId: string, stageId: string): Promise<void> {
    this.assertOwnsRun(owner, runId);
    await this.ensureStageWorkspace(owner, runId, stageId);
  }

  private executionList(runId: string, stageId: string): StageExecution[] {
    const key = this.stageKey(runId, stageId);
    let list = this.executions.get(key);
    if (!list) {
      list = [];
      this.executions.set(key, list);
    }
    return list;
  }

  private execution(runId: string, stageId: string, attempt: number): StageExecution {
    const found = this.executions.get(this.stageKey(runId, stageId))?.find((e) => e.attempt === attempt);
    if (!found) throw new Error(`Stage execution not found: ${runId}/${stageId} attempt ${attempt}`);
    return found;
  }

  async createStageExecution(owner: OwnerScope, runId: string, stageId: string): Promise<StageExecution> {
    this.assertOwnsRun(owner, runId);
    this.run(runId);
    const list = this.executionList(runId, stageId);
    const attempt = list.reduce((max, e) => Math.max(max, e.attempt), 0) + 1;
    const row: StageExecution = {
      run_id: runId,
      stage_id: stageId,
      attempt,
      status: "pending",
      verification_outcome: "not_run",
      envelope: null,
      auto_resume_count: 0,
    };
    list.push(row);
    return clone(row);
  }

  async listStageExecutions(owner: OwnerScope, runId: string, stageId: string): Promise<StageExecution[]> {
    if (!this.ownsRun(owner, runId)) return [];
    const list = this.executions.get(this.stageKey(runId, stageId)) ?? [];
    return clone([...list].sort((a, b) => a.attempt - b.attempt));
  }

  async getLatestStageExecution(owner: OwnerScope, runId: string, stageId: string): Promise<StageExecution | null> {
    if (!this.ownsRun(owner, runId)) return null;
    const list = await this.listStageExecutions(owner, runId, stageId);
    return list.at(-1) ?? null;
  }

  async countStageAttempts(owner: OwnerScope, runId: string, stageId: string): Promise<number> {
    if (!this.ownsRun(owner, runId)) return 0;
    return this.executions.get(this.stageKey(runId, stageId))?.length ?? 0;
  }

  async getStageExecution(owner: OwnerScope, runId: string, stageId: string, attempt: number): Promise<StageExecution> {
    this.assertOwnsRun(owner, runId);
    return clone(this.execution(runId, stageId, attempt));
  }

  async listInterruptedStageExecutions(owner: OwnerScope): Promise<StageExecution[]> {
    return this.interruptedStageExecutions(owner).map(({ row }) => row);
  }

  async listInterruptedStageExecutionsAllOwners(): Promise<OwnedRow<StageExecution>[]> {
    return this.interruptedStageExecutions(undefined);
  }

  private interruptedStageExecutions(owner: OwnerScope | undefined): OwnedRow<StageExecution>[] {
    const out: OwnedRow<StageExecution>[] = [];
    for (const list of this.executions.values()) {
      const latest = list.reduce<StageExecution | undefined>(
        (best, e) => (best === undefined || e.attempt > best.attempt ? e : best),
        undefined,
      );
      if (latest?.status !== "interrupted") continue;
      const run = this.runs.get(latest.run_id);
      if (run === undefined || (owner !== undefined && run.owner_scope !== owner.id)) continue;
      out.push({ owner: ownerScope(run.owner_scope), row: clone(latest) });
    }
    return out.sort((a, b) => binary(a.row.run_id, b.row.run_id) || binary(a.row.stage_id, b.row.stage_id));
  }

  async updateStageExecution(
    owner: OwnerScope,
    runId: string,
    stageId: string,
    attempt: number,
    patch: StageExecutionPatch,
  ): Promise<void> {
    this.assertOwnsRun(owner, runId);
    if (Object.values(patch).every((value) => value === undefined)) return;
    const row = this.execution(runId, stageId, attempt);
    if (patch.status !== undefined) row.status = patch.status;
    if (patch.verification_outcome !== undefined) row.verification_outcome = patch.verification_outcome;
    if (patch.started_at !== undefined) row.started_at = patch.started_at;
    if (patch.finished_at !== undefined) row.finished_at = patch.finished_at;
    if (patch.envelope !== undefined) row.envelope = clone(patch.envelope);
    if (patch.cost_usd !== undefined) row.cost_usd = patch.cost_usd;
    if (patch.usage !== undefined) row.usage = clone(patch.usage);
    if (patch.auto_resume_count !== undefined) row.auto_resume_count = patch.auto_resume_count;
    if (patch.function_route !== undefined) {
      if (patch.function_route === null) delete row.function_route;
      else row.function_route = clone(patch.function_route);
    }
  }

  async upsertVerificationCheckResult(
    owner: OwnerScope,
    runId: string,
    stageId: string,
    result: VerificationCheckResultPatch,
    options?: { attempt?: number },
  ): Promise<void> {
    this.assertOwnsRun(owner, runId);
    const attempt = options?.attempt ?? 1;
    this.execution(runId, stageId, attempt);
    const key = this.stageKey(runId, stageId);
    const list = this.checks.get(key) ?? [];
    this.checks.set(key, list);
    const existing = list.find((c) => c.attempt === attempt && c.check_id === result.check_id);
    if (existing) {
      existing.check_type = result.check_type;
      existing.status = result.status;
      if (result.started_at !== undefined) existing.started_at = result.started_at;
      if (result.finished_at !== undefined) existing.finished_at = result.finished_at;
      if (result.evidence !== undefined) existing.evidence = clone(result.evidence);
      return;
    }
    list.push({
      run_id: runId,
      stage_id: stageId,
      attempt,
      check_id: result.check_id,
      check_type: result.check_type,
      status: result.status,
      ...(result.started_at !== undefined ? { started_at: result.started_at } : {}),
      ...(result.finished_at !== undefined ? { finished_at: result.finished_at } : {}),
      ...(result.evidence !== undefined ? { evidence: clone(result.evidence) } : {}),
    });
  }

  async listVerificationCheckResults(
    owner: OwnerScope,
    runId: string,
    stageId: string,
    attempt?: number,
  ): Promise<VerificationCheckResult[]> {
    if (!this.ownsRun(owner, runId)) return [];
    const list = this.checks.get(this.stageKey(runId, stageId)) ?? [];
    const rows =
      attempt === undefined
        ? list.map((row, index) => ({ row, index })).sort((a, b) => a.row.attempt - b.row.attempt || a.index - b.index).map((x) => x.row)
        : list.filter((c) => c.attempt === attempt);
    return clone(rows);
  }

  async writeEnvelope(
    owner: OwnerScope,
    runId: string,
    stageId: string,
    envelope: StageEnvelope,
    options?: { attempt?: number },
  ): Promise<void> {
    this.assertOwnsRun(owner, runId);
    const attempt = options?.attempt ?? 1;
    await this.ensureAttemptWorkspace(owner, runId, stageId);
    this.stageRow(runId, stageId).envelope = clone(envelope);
    await this.updateStageExecution(owner, runId, stageId, attempt, { envelope });
  }

  async readEnvelope(owner: OwnerScope, runId: string, stageId: string, attempt?: number): Promise<StageEnvelope> {
    this.assertOwnsRun(owner, runId);
    if (attempt !== undefined) {
      const execution = this.execution(runId, stageId, attempt);
      if (execution.envelope != null) return clone(execution.envelope);
      throw new Error(`Envelope not found: ${runId}/${stageId}`);
    }
    const latest = await this.getLatestStageExecution(owner, runId, stageId);
    if (latest?.envelope != null) return latest.envelope;
    const fromStage = this.stages.get(runId)?.get(stageId)?.envelope;
    if (fromStage != null) return clone(fromStage);
    throw new Error(`Envelope not found: ${runId}/${stageId}`);
  }

  async appendStageEvent(
    owner: OwnerScope,
    runId: string,
    stageId: string,
    event: StageLogLine,
    options?: { attempt?: number },
  ): Promise<void> {
    this.assertOwnsRun(owner, runId);
    const attempt = options?.attempt ?? 1;
    await this.ensureAttemptWorkspace(owner, runId, stageId);
    const rest: Record<string, unknown> = clone({ ...event });
    delete rest.event;
    delete rest.at;
    const key = this.stageKey(runId, stageId);
    const list = this.events.get(key) ?? [];
    this.events.set(key, list);
    list.push({
      attempt,
      event: { event: event.event, at: new Date().toISOString(), ...rest } as StageLogEvent,
    });
  }

  async listStageEvents(owner: OwnerScope, runId: string, stageId: string, attempt?: number): Promise<StageLogEvent[]> {
    if (!this.ownsRun(owner, runId)) return [];
    const list = this.events.get(this.stageKey(runId, stageId)) ?? [];
    return clone(list.filter((e) => !attempt || e.attempt === attempt).map((e) => e.event));
  }

  private async stageSnapshots(run: RunRecord): Promise<StageSnapshot[]> {
    const stageIds = run.pipeline_dag?.stage_ids;
    const ids = stageIds?.length ? stageIds : [...(this.stages.get(run.run_id)?.keys() ?? [])].sort();
    const workspaceDir = this.getWorkspaceDir(run.run_id);
    const snapshots = await Promise.all(
      ids.map((stageId) => buildStageSnapshotFromStore(this, ownerScope(run.owner_scope), run.run_id, stageId, workspaceDir)),
    );
    return stageIds?.length ? orderStageSnapshots(stageIds, snapshots) : snapshots;
  }

  // ---- lists and reads ----

  private matchesPipeline(run: RunRecord, pipeline: string | undefined): boolean {
    if (pipeline === undefined || pipeline.trim().length === 0) return true;
    const trimmed = pipeline.trim();
    return (
      run.pipeline_id === trimmed ||
      run.pipeline_path === trimmed ||
      run.pipeline_path === normalizeCatalogPath(trimmed)
    );
  }

  async listRuns(owner: OwnerScope, filter?: ListRunsFilter): Promise<RunSummary[]> {
    return (await this.queryRuns(owner, filter)).map(({ row }) => row);
  }

  async listRunsAllOwners(filter?: ListRunsFilter): Promise<OwnedRow<RunSummary>[]> {
    return this.queryRuns(undefined, filter);
  }

  private async queryRuns(owner: OwnerScope | undefined, filter?: ListRunsFilter): Promise<OwnedRow<RunSummary>[]> {
    const rows = [...this.runs.values()]
      .filter((run) => filter?.status === undefined || run.status === filter.status)
      .filter((run) => filter?.since === undefined || run.created_at >= filter.since)
      .filter((run) => this.matchesPipeline(run, filter?.pipeline))
      .filter((run) => filter?.caller_id === undefined || run.caller_id === filter.caller_id)
      .filter((run) => owner === undefined || run.owner_scope === owner.id)
      .filter((run) =>
        filter?.origin === "eval" ? run.origin === "eval" : filter?.origin === "any" || run.origin !== "eval",
      )
      .sort(newestFirst);
    const out: OwnedRow<RunSummary>[] = [];
    for (const run of rows) {
      const { active_feedback_loop } = this.feedbackHistory(run.run_id);
      out.push({
        owner: ownerScope(run.owner_scope),
        row: projectRunSummary(this.meta(run), await this.stageSnapshots(run), { active_feedback_loop }),
      });
    }
    return out;
  }

  async listRunStatRows(owner: OwnerScope, filter: ListRunStatsFilter): Promise<RunStatRow[]> {
    return [...this.runs.values()]
      .filter((run) => run.created_at >= filter.since && run.created_at <= filter.until && run.origin !== "eval")
      .filter((run) => filter.status === undefined || run.status === filter.status)
      .filter((run) => this.matchesPipeline(run, filter.pipeline))
      .filter((run) => run.owner_scope === owner.id)
      .sort(oldestFirst)
      .map((run) => ({ pipeline_id: run.pipeline_id, status: run.status, created_at: run.created_at }));
  }

  async listRunOverviewRows(owner: OwnerScope, since: string): Promise<OverviewRunRow[]> {
    return [...this.runs.values()]
      .filter((run) => run.created_at >= since && run.origin !== "eval")
      .filter((run) => run.owner_scope === owner.id)
      .sort(newestFirst)
      .map((run) => {
        let cost: number | undefined;
        for (const [key, list] of this.executions) {
          if (!key.startsWith(`${run.run_id}\0`)) continue;
          for (const e of list) if (e.cost_usd !== undefined) cost = (cost ?? 0) + e.cost_usd;
        }
        return {
          run_id: run.run_id,
          pipeline_id: run.pipeline_id,
          status: run.status,
          created_at: run.created_at,
          ...(run.finished_at != null ? { finished_at: run.finished_at } : {}),
          ...(cost !== undefined ? { cost_usd: cost } : {}),
        };
      });
  }

  async readRun(owner: OwnerScope, runId: string): Promise<RunDetail> {
    this.assertOwnsRun(owner, runId);
    const run = this.run(runId);
    const meta = this.meta(run);
    return projectRunDetail(
      meta,
      await this.stageSnapshots(run),
      run.task_yaml,
      meta.pipeline_dag ?? null,
      this.feedbackHistory(runId),
    );
  }

  // ---- feedback loops, replays, stage passes, fork generations ----

  private loopRow(runId: string, loopId: string): FeedbackLoopRecord & { seq: number } {
    const row = this.loops.get(runId)?.find((l) => l.loop_id === loopId);
    if (!row) throw notFound("Feedback loop", `${runId}/${loopId}`);
    return row;
  }

  private replayRow(runId: string, replayId: string): FeedbackReplayRecord & { seq: number } {
    const row = this.replays.get(runId)?.find((r) => r.replay_id === replayId);
    if (!row) throw notFound("Feedback replay", `${runId}/${replayId}`);
    return row;
  }

  private static strip<T extends { seq: number }>(row: T): Omit<T, "seq"> {
    const { seq: _seq, ...rest } = clone(row);
    return rest;
  }

  async createFeedbackLoop(owner: OwnerScope, runId: string, input: CreateFeedbackLoopInput): Promise<FeedbackLoopRecord> {
    this.assertOwnsRun(owner, runId);
    this.run(runId);
    const list = this.loops.get(runId) ?? [];
    this.loops.set(runId, list);
    if (list.some((l) => l.loop_id === input.loop_id)) {
      throw new Error(`Feedback loop already exists: ${runId}/${input.loop_id}`);
    }
    const now = new Date().toISOString();
    list.push({
      run_id: runId,
      loop_id: input.loop_id,
      source_stage_id: input.source_stage_id,
      source_attempt: input.source_attempt,
      policy: clone(input.policy),
      state: input.state ?? "active",
      created_at: now,
      updated_at: now,
      seq: this.seq++,
    });
    return this.getFeedbackLoop(owner, runId, input.loop_id);
  }

  async getFeedbackLoop(owner: OwnerScope, runId: string, loopId: string): Promise<FeedbackLoopRecord> {
    this.assertOwnsRun(owner, runId);
    return MemoryRunStore.strip(this.loopRow(runId, loopId));
  }

  async listFeedbackLoops(owner: OwnerScope, runId: string): Promise<FeedbackLoopRecord[]> {
    this.assertOwnsRun(owner, runId);
    this.run(runId);
    return [...(this.loops.get(runId) ?? [])].sort(oldestFirst).map(MemoryRunStore.strip);
  }

  async updateFeedbackLoop(
    owner: OwnerScope,
    runId: string,
    loopId: string,
    patch: FeedbackLoopPatch,
    options?: { expectedState?: FeedbackLoopState },
  ): Promise<boolean> {
    this.assertOwnsRun(owner, runId);
    const row = this.loopRow(runId, loopId);
    if (options?.expectedState !== undefined && row.state !== options.expectedState) return false;
    row.updated_at = new Date().toISOString();
    if (patch.state !== undefined) row.state = patch.state;
    if (patch.current_replay_id !== undefined) row.current_replay_id = patch.current_replay_id;
    if (patch.current_replay_number !== undefined) row.current_replay_number = patch.current_replay_number;
    if (patch.policy !== undefined) row.policy = clone(patch.policy);
    if (patch.deferred_send_back !== undefined) {
      if (patch.deferred_send_back === null) delete row.deferred_send_back;
      else row.deferred_send_back = clone(patch.deferred_send_back);
    }
    return true;
  }

  async createFeedbackReplay(owner: OwnerScope, runId: string, input: CreateFeedbackReplayInput): Promise<FeedbackReplayRecord> {
    this.assertOwnsRun(owner, runId);
    this.loopRow(runId, input.loop_id);
    const list = this.replays.get(runId) ?? [];
    this.replays.set(runId, list);
    if (list.some((r) => r.replay_id === input.replay_id)) {
      throw new Error(`Feedback replay already exists: ${runId}/${input.replay_id}`);
    }
    const now = new Date().toISOString();
    list.push({
      ...clone(input),
      run_id: runId,
      status: input.status ?? "scheduled",
      created_at: now,
      updated_at: now,
      seq: this.seq++,
    });
    return this.getFeedbackReplay(owner, runId, input.replay_id);
  }

  async getFeedbackReplay(owner: OwnerScope, runId: string, replayId: string): Promise<FeedbackReplayRecord> {
    this.assertOwnsRun(owner, runId);
    return MemoryRunStore.strip(this.replayRow(runId, replayId));
  }

  async listFeedbackReplays(owner: OwnerScope, runId: string, loopId: string): Promise<FeedbackReplayRecord[]> {
    this.assertOwnsRun(owner, runId);
    this.loopRow(runId, loopId);
    return (this.replays.get(runId) ?? [])
      .filter((r) => r.loop_id === loopId)
      .sort((a, b) => a.replay_number - b.replay_number)
      .map(MemoryRunStore.strip);
  }

  async updateFeedbackReplay(owner: OwnerScope, runId: string, replayId: string, patch: FeedbackReplayPatch): Promise<void> {
    this.assertOwnsRun(owner, runId);
    const row = this.replayRow(runId, replayId);
    row.updated_at = new Date().toISOString();
    if (patch.status !== undefined) row.status = patch.status;
  }

  async createFeedbackReplayStagePass(
    owner: OwnerScope,
    runId: string,
    input: CreateFeedbackReplayStagePassInput,
  ): Promise<FeedbackReplayStagePassRecord> {
    this.assertOwnsRun(owner, runId);
    this.replayRow(runId, input.replay_id);
    const key = this.stageKey(runId, input.replay_id);
    const list = this.passes.get(key) ?? [];
    this.passes.set(key, list);
    if (list.some((p) => p.stage_id === input.stage_id)) {
      throw new Error(`Feedback replay stage pass already exists: ${runId}/${input.replay_id}/${input.stage_id}`);
    }
    const row: FeedbackReplayStagePassRecord = {
      run_id: runId,
      replay_id: input.replay_id,
      stage_id: input.stage_id,
      stage_attempt: input.stage_attempt,
      ...(input.session_origin_attempt != null ? { session_origin_attempt: input.session_origin_attempt } : {}),
      session_mode: input.session_mode,
      status: input.status ?? "pending",
      ...(input.started_at != null ? { started_at: input.started_at } : {}),
      ...(input.finished_at != null ? { finished_at: input.finished_at } : {}),
      ...(input.emitted_envelope !== undefined ? { emitted_envelope: clone(input.emitted_envelope) } : {}),
    };
    list.push(row);
    return clone(row);
  }

  async listFeedbackReplayStagePasses(owner: OwnerScope, runId: string, replayId: string): Promise<FeedbackReplayStagePassRecord[]> {
    this.assertOwnsRun(owner, runId);
    this.replayRow(runId, replayId);
    const list = this.passes.get(this.stageKey(runId, replayId)) ?? [];
    return clone([...list].sort((a, b) => binary(a.stage_id, b.stage_id)));
  }

  async updateFeedbackReplayStagePass(
    owner: OwnerScope,
    runId: string,
    replayId: string,
    stageId: string,
    patch: FeedbackReplayStagePassPatch,
  ): Promise<void> {
    this.assertOwnsRun(owner, runId);
    if (Object.values(patch).every((value) => value === undefined)) return;
    const row = this.passes.get(this.stageKey(runId, replayId))?.find((p) => p.stage_id === stageId);
    if (!row) throw notFound("Feedback replay stage pass", `${runId}/${replayId}/${stageId}`);
    if (patch.status !== undefined) row.status = patch.status;
    if (patch.stage_attempt !== undefined) row.stage_attempt = patch.stage_attempt;
    for (const key of ["started_at", "finished_at"] as const) {
      const value = patch[key];
      if (value === undefined) continue;
      if (value === null) delete row[key];
      else row[key] = value;
    }
    if (patch.emitted_envelope !== undefined) {
      if (patch.emitted_envelope === null) delete row.emitted_envelope;
      else row.emitted_envelope = clone(patch.emitted_envelope);
    }
  }

  async createForkGeneration(owner: OwnerScope, runId: string, input: CreateForkGenerationInput): Promise<ForkGenerationRecord> {
    this.assertOwnsRun(owner, runId);
    this.run(runId);
    if (input.replay_id !== undefined) this.replayRow(runId, input.replay_id);
    const list = this.forks.get(runId) ?? [];
    this.forks.set(runId, list);
    if (list.some((g) => g.generation_id === input.generation_id)) {
      throw new Error(`Fork generation already exists: ${runId}/${input.generation_id}`);
    }
    const now = new Date().toISOString();
    const row = {
      run_id: runId,
      generation_id: input.generation_id,
      ...(input.replay_id !== undefined ? { replay_id: input.replay_id } : {}),
      fork_parent_stage_id: input.fork_parent_stage_id,
      generation_number: input.generation_number,
      clone_stage_ids: [...input.clone_stage_ids],
      status: input.status ?? "active",
      created_at: now,
      updated_at: now,
      seq: this.seq++,
    };
    list.push(row);
    return MemoryRunStore.strip(row);
  }

  async listForkGenerations(
    owner: OwnerScope,
    runId: string,
    options?: { replayId?: string; forkParentStageId?: string },
  ): Promise<ForkGenerationRecord[]> {
    this.assertOwnsRun(owner, runId);
    this.run(runId);
    return (this.forks.get(runId) ?? [])
      .filter((g) => options?.replayId === undefined || g.replay_id === options.replayId)
      .filter((g) => options?.forkParentStageId === undefined || g.fork_parent_stage_id === options.forkParentStageId)
      .sort(oldestFirst)
      .map(MemoryRunStore.strip);
  }

  async updateForkGeneration(owner: OwnerScope, runId: string, generationId: string, patch: ForkGenerationPatch): Promise<void> {
    this.assertOwnsRun(owner, runId);
    const row = this.forks.get(runId)?.find((g) => g.generation_id === generationId);
    if (!row) throw notFound("Fork generation", `${runId}/${generationId}`);
    row.updated_at = new Date().toISOString();
    if (patch.status !== undefined) row.status = patch.status;
  }

  private feedbackHistory(runId: string): FeedbackProjectionInput {
    const replays = (this.replays.get(runId) ?? []).map(MemoryRunStore.strip);
    return projectFeedbackHistory({
      loops: [...(this.loops.get(runId) ?? [])].sort(oldestFirst).map(MemoryRunStore.strip),
      replays,
      stagePasses: clone(replays.flatMap((r) => this.passes.get(this.stageKey(runId, r.replay_id)) ?? [])),
      forkGenerations: [...(this.forks.get(runId) ?? [])].sort(oldestFirst).map(MemoryRunStore.strip),
    });
  }

  // ---- projects and triggers ----

  async ensureProject(owner: OwnerScope, absPath: string): Promise<string> {
    const resolved = path.resolve(absPath);
    let st;
    try {
      st = statSync(resolved);
    } catch {
      throw new Error(`project_root does not exist: ${resolved}`);
    }
    if (!st.isDirectory()) throw new Error(`project_root is not a directory: ${resolved}`);
    const normalized = normalizeProjectRoot(absPath);
    if (normalized === path.parse(normalized).root) {
      throw new Error(`project_root must not be filesystem root: ${normalized}`);
    }
    this.projects.add(`${owner.id}\0${normalized}`);
    return normalized;
  }

  async removeProject(owner: OwnerScope, absPath: string): Promise<boolean> {
    const keys = registrationsToRemove(await this.listRegisteredProjects(owner), absPath);
    for (const key of keys) this.projects.delete(`${owner.id}\0${key}`);
    return keys.length > 0;
  }

  async listRegisteredProjects(owner: OwnerScope): Promise<string[]> {
    const prefix = `${owner.id}\0`;
    return [...this.projects].filter((key) => key.startsWith(prefix)).map((key) => key.slice(prefix.length)).sort();
  }

  async listRegisteredProjectsAllOwners(): Promise<OwnedRow<string>[]> {
    return [...this.projects]
      .map((key) => {
        const separator = key.indexOf("\0");
        return { ownerId: key.slice(0, separator), root: key.slice(separator + 1) };
      })
      .sort((a, b) => (a.ownerId === b.ownerId ? a.root.localeCompare(b.root) : a.ownerId.localeCompare(b.ownerId)))
      .map(({ ownerId, root }) => ({ owner: ownerScope(ownerId), row: root }));
  }

  async upsertTrigger(owner: OwnerScope, input: UpsertTriggerInput): Promise<TriggerRecord> {
    const now = new Date().toISOString();
    const key = ownerKey(owner, input.id);
    const existing = this.triggers.get(key);
    if (existing) {
      existing.definition_ref = input.definitionRef;
      existing.enabled = input.enabled;
      existing.updated_at = now;
    } else {
      this.triggers.set(key, {
        id: input.id,
        definition_ref: input.definitionRef,
        enabled: input.enabled,
        created_at: now,
        updated_at: now,
      });
    }
    return clone(this.triggers.get(key)!);
  }

  async getTrigger(owner: OwnerScope, id: string): Promise<TriggerRecord | null> {
    return clone(this.triggers.get(ownerKey(owner, id)) ?? null);
  }

  async listTriggers(owner: OwnerScope): Promise<TriggerRecord[]> {
    const prefix = ownerKey(owner, "");
    return clone(
      [...this.triggers.entries()]
        .filter(([key]) => key.startsWith(prefix))
        .map(([, row]) => row)
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
    );
  }

  private trigger(owner: OwnerScope, id: string): TriggerRecord {
    const row = this.triggers.get(ownerKey(owner, id));
    if (!row) throw notFound("Trigger", id);
    return row;
  }

  async recordTriggerFired(owner: OwnerScope, id: string, runId: string): Promise<void> {
    const row = this.trigger(owner, id);
    const now = new Date().toISOString();
    row.last_fired_at = now;
    row.last_run_id = runId;
    row.updated_at = now;
    this.fires.push({ owner_scope: owner.id, trigger_id: id, run_id: runId, fired_at: now, seq: this.seq++ });
  }

  async recordTriggerFireFailed(owner: OwnerScope, id: string, failure: { code: string; message: string }): Promise<void> {
    this.fires.push({
      owner_scope: owner.id,
      trigger_id: id,
      run_id: null,
      fired_at: new Date().toISOString(),
      error_code: failure.code,
      error: failure.message,
      seq: this.seq++,
    });
  }

  async listTriggerFires(owner: OwnerScope, triggerId: string, limit: number): Promise<TriggerFireRecord[]> {
    return this.fires
      .filter((f) => f.owner_scope === owner.id && f.trigger_id === triggerId)
      .sort((a, b) => binary(b.fired_at, a.fired_at) || b.seq - a.seq)
      .slice(0, Math.max(0, limit))
      .map((f) => ({
        fired_at: f.fired_at,
        run_id: f.run_id,
        ...(f.error_code !== undefined ? { error_code: f.error_code } : {}),
        ...(f.error !== undefined ? { error: f.error } : {}),
      }));
  }

  async setTriggerNextRun(owner: OwnerScope, id: string, nextRunAt: string): Promise<void> {
    const row = this.trigger(owner, id);
    row.next_run_at = nextRunAt;
    row.updated_at = new Date().toISOString();
  }

  async getTriggerAdapterState(owner: OwnerScope, triggerId: string, key: string): Promise<string | null> {
    return (await this.getTriggerAdapterStateMeta(owner, triggerId, key))?.value ?? null;
  }

  async getTriggerAdapterStateMeta(owner: OwnerScope, triggerId: string, key: string): Promise<{ value: string; updated_at: string } | null> {
    const row = this.adapterState.get(`${owner.id}\0${triggerId}\0${key}`);
    return row ? { ...row } : null;
  }

  async setTriggerAdapterState(owner: OwnerScope, triggerId: string, key: string, value: string): Promise<void> {
    this.adapterState.set(`${owner.id}\0${triggerId}\0${key}`, { value, updated_at: new Date().toISOString() });
  }
}
