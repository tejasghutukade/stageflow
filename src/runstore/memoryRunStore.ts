import { statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import type { StageLogLine } from "../agent/activity.js";
import { MemoryRevisionStore } from "../catalog/memoryRevisionStore.js";
import type { RevisionStore } from "../catalog/revisionStore.js";
import type { StageEnvelope } from "../types/envelope.js";
import type { InlinePipelineDefinition } from "../types/pipeline.js";
import type { OverviewRunRow } from "./overviewSummary.js";
import { normalizeCatalogPath, normalizeProjectRoot } from "./normalizeCatalogPath.js";
import { newRunId } from "./paths.js";
import { parsePipelineDagSnapshot } from "./pipelineDagSnapshot.js";
import { orderStageSnapshots, projectRunDetail, projectRunSummary } from "./runProjection.js";
import { nextFinishedAt } from "./runStatusClock.js";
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
  FeedbackLoopHistory,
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
} from "./port.js";

/**
 * In-memory `RunStore` for the conformance suite and tests. It keeps the run,
 * stage, attempt, feedback-loop, fork and trigger rows that `SqliteRunStore`
 * keeps and projects them with the same helpers. It writes nothing to disk:
 * `getWorkspaceDir` returns a path that is never created, so stages list no
 * artifacts. `ensureProject` reads the disk to check the folder exists, as
 * SQLite's does. Eval methods are not implemented (#238 moves them off `RunStore`),
 * and the artifact index methods do nothing because the store holds no
 * artifact index.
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
  trigger_id: string;
  run_id: string | null;
  fired_at: string;
  error_code?: string;
  error?: string;
  seq: number;
};

const EVAL_UNSUPPORTED = "MemoryRunStore does not implement eval methods";

function notFound(what: string, id: string): Error {
  return new Error(`${what} not found: ${id}`);
}

function clone<T>(value: T): T {
  return value === undefined ? value : structuredClone(value);
}

/** Byte-order string compare, as SQLite's default BINARY collation sorts `ORDER BY`. */
function binary(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function newestFirst<T extends { created_at: string; seq: number }>(a: T, b: T): number {
  return binary(b.created_at, a.created_at) || b.seq - a.seq;
}

function oldestFirst<T extends { created_at: string; seq: number }>(a: T, b: T): number {
  return binary(a.created_at, b.created_at) || a.seq - b.seq;
}

export class MemoryRunStore implements RunStore {
  readonly revisions: RevisionStore;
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

  constructor(options?: { workspaceRoot?: string; revisions?: RevisionStore }) {
    this.workspaceRoot =
      options?.workspaceRoot ?? path.join(tmpdir(), `stageflow-memory-runs-${randomBytes(4).toString("hex")}`);
    this.revisions = options?.revisions ?? new MemoryRevisionStore();
  }

  async close(): Promise<void> {}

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
      const existing = this.runByDispatchKey(input.dispatchKey);
      if (existing) return existing;
    }
    if (input.submission) {
      const existing = this.submissions.get(input.submission.key);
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
      this.submissions.set(input.submission.key, {
        key: input.submission.key,
        requestHash: input.submission.requestHash,
        runId,
      });
    }
    return { runId, workspaceDir: this.getWorkspaceDir(runId), ...(input.dispatchKey ? { created: true } : {}) };
  }

  async findRunByDispatchKey(dispatchKey: string): Promise<CreatedRun | undefined> {
    return this.runByDispatchKey(dispatchKey);
  }

  private runByDispatchKey(dispatchKey: string): CreatedRun | undefined {
    for (const run of this.runs.values()) {
      if (run.dispatch_key === dispatchKey) {
        return { runId: run.run_id, workspaceDir: this.getWorkspaceDir(run.run_id), created: false };
      }
    }
    return undefined;
  }

  async getRunBySubmission(key: string): Promise<RunSubmissionRecord | null> {
    const row = this.submissions.get(key);
    return row ? { ...row } : null;
  }

  private run(runId: string): RunRecord {
    const run = this.runs.get(runId);
    if (!run) throw notFound("Run", runId);
    return run;
  }

  private applyStatus(run: RunRecord, status: RunStatus): void {
    const now = new Date().toISOString();
    const decision = nextFinishedAt({ nextStatus: status, currentFinishedAt: run.finished_at, now });
    run.status = status;
    run.updated_at = now;
    if (decision.action === "stamp") run.finished_at = decision.finishedAt;
    if (decision.action === "clear") run.finished_at = null;
  }

  async updateRunStatus(runId: string, status: RunStatus): Promise<void> {
    this.applyStatus(this.run(runId), status);
  }

  async tryUpdateRunStatus(runId: string, status: RunStatus, expectedStatus: RunStatus): Promise<boolean> {
    const run = this.run(runId);
    if (run.status !== expectedStatus) return false;
    this.applyStatus(run, status);
    return true;
  }

  async patchRunWorkspaceBinding(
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
    const run = this.run(runId);
    for (const [key, value] of set) (run as Record<string, unknown>)[key] = value;
    run.updated_at = new Date().toISOString();
  }

  async appendConfigOrigins(runId: string, origins: ConfigOriginRecord[]): Promise<void> {
    if (origins.length === 0) return;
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

  async setCancelReason(runId: string, reason: string): Promise<void> {
    const run = this.run(runId);
    run.cancel_reason = reason;
    run.updated_at = new Date().toISOString();
  }

  async setRunDiskUsage(runId: string, diskBytes: number, measuredAt: string): Promise<void> {
    const run = this.run(runId);
    run.disk_bytes = diskBytes;
    run.disk_measured_at = measuredAt;
  }

  async setSlimmedAt(runId: string, slimmedAt: string): Promise<void> {
    this.run(runId).slimmed_at = slimmedAt;
  }

  async markIndexedArtifactsExpired(): Promise<void> {}

  async markSlimmedIndexedArtifacts(): Promise<string[]> {
    return [];
  }

  async restorePresentSlimmedIndexedArtifacts(): Promise<void> {}

  async repairMissingIndexedArtifacts(): Promise<void> {}

  async deleteRun(runId: string): Promise<void> {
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

  async updatePipelineDag(runId: string, dag: RunPipelineDagSnapshot): Promise<void> {
    const run = this.run(runId);
    run.pipeline_dag = clone(dag);
    run.updated_at = new Date().toISOString();
  }

  async readRunMeta(runId: string): Promise<RunMeta> {
    return this.meta(this.run(runId));
  }

  async readRunIdentity(runId: string): Promise<RunIdentity | undefined> {
    const run = this.runs.get(runId);
    if (!run) return undefined;
    return {
      pipelineId: run.pipeline_id,
      projectRoot: run.project_root,
      status: run.status,
      finishedAt: run.finished_at,
      origin: run.origin,
    };
  }

  async readRunOrigin(runId: string): Promise<string | null> {
    return this.runs.get(runId)?.origin ?? null;
  }

  async readTaskYaml(runId: string): Promise<string> {
    return this.run(runId).task_yaml;
  }

  async readPipelineBody(runId: string): Promise<string | null> {
    return this.run(runId).pipeline_body;
  }

  async updateRunManifest(runId: string, manifest: unknown): Promise<void> {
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

  async ensureStageWorkspace(runId: string, stageId: string): Promise<void> {
    this.run(runId);
    this.stageRow(runId, stageId);
  }

  async ensureAttemptWorkspace(runId: string, stageId: string): Promise<void> {
    await this.ensureStageWorkspace(runId, stageId);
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

  async createStageExecution(runId: string, stageId: string): Promise<StageExecution> {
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

  async listStageExecutions(runId: string, stageId: string): Promise<StageExecution[]> {
    const list = this.executions.get(this.stageKey(runId, stageId)) ?? [];
    return clone([...list].sort((a, b) => a.attempt - b.attempt));
  }

  async getLatestStageExecution(runId: string, stageId: string): Promise<StageExecution | null> {
    const list = await this.listStageExecutions(runId, stageId);
    return list.at(-1) ?? null;
  }

  async countStageAttempts(runId: string, stageId: string): Promise<number> {
    return this.executions.get(this.stageKey(runId, stageId))?.length ?? 0;
  }

  async getStageExecution(runId: string, stageId: string, attempt: number): Promise<StageExecution> {
    return clone(this.execution(runId, stageId, attempt));
  }

  async listInterruptedStageExecutions(): Promise<StageExecution[]> {
    const out: StageExecution[] = [];
    for (const list of this.executions.values()) {
      const latest = list.reduce<StageExecution | undefined>(
        (best, e) => (best === undefined || e.attempt > best.attempt ? e : best),
        undefined,
      );
      if (latest?.status === "interrupted") out.push(clone(latest));
    }
    return out.sort((a, b) => binary(a.run_id, b.run_id) || binary(a.stage_id, b.stage_id));
  }

  async updateStageExecution(
    runId: string,
    stageId: string,
    attempt: number,
    patch: StageExecutionPatch,
  ): Promise<void> {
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
    runId: string,
    stageId: string,
    result: VerificationCheckResultPatch,
    options?: { attempt?: number },
  ): Promise<void> {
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
    runId: string,
    stageId: string,
    attempt?: number,
  ): Promise<VerificationCheckResult[]> {
    const list = this.checks.get(this.stageKey(runId, stageId)) ?? [];
    const rows =
      attempt === undefined
        ? list.map((row, index) => ({ row, index })).sort((a, b) => a.row.attempt - b.row.attempt || a.index - b.index).map((x) => x.row)
        : list.filter((c) => c.attempt === attempt);
    return clone(rows);
  }

  async writeEnvelope(
    runId: string,
    stageId: string,
    envelope: StageEnvelope,
    options?: { attempt?: number },
  ): Promise<void> {
    const attempt = options?.attempt ?? 1;
    await this.ensureAttemptWorkspace(runId, stageId);
    this.stageRow(runId, stageId).envelope = clone(envelope);
    await this.updateStageExecution(runId, stageId, attempt, { envelope });
  }

  async readEnvelope(runId: string, stageId: string, attempt?: number): Promise<StageEnvelope> {
    if (attempt !== undefined) {
      const execution = this.execution(runId, stageId, attempt);
      if (execution.envelope != null) return clone(execution.envelope);
      throw new Error(`Envelope not found: ${runId}/${stageId}`);
    }
    const latest = await this.getLatestStageExecution(runId, stageId);
    if (latest?.envelope != null) return latest.envelope;
    const fromStage = this.stages.get(runId)?.get(stageId)?.envelope;
    if (fromStage != null) return clone(fromStage);
    throw new Error(`Envelope not found: ${runId}/${stageId}`);
  }

  async appendStageEvent(
    runId: string,
    stageId: string,
    event: StageLogLine,
    options?: { attempt?: number },
  ): Promise<void> {
    const attempt = options?.attempt ?? 1;
    await this.ensureAttemptWorkspace(runId, stageId);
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

  async listStageEvents(runId: string, stageId: string, attempt?: number): Promise<StageLogEvent[]> {
    const list = this.events.get(this.stageKey(runId, stageId)) ?? [];
    return clone(list.filter((e) => !attempt || e.attempt === attempt).map((e) => e.event));
  }

  private async stageSnapshots(run: RunRecord): Promise<StageSnapshot[]> {
    const stageIds = run.pipeline_dag?.stage_ids;
    const ids = stageIds?.length ? stageIds : [...(this.stages.get(run.run_id)?.keys() ?? [])].sort();
    const workspaceDir = this.getWorkspaceDir(run.run_id);
    const snapshots = await Promise.all(
      ids.map((stageId) => buildStageSnapshotFromStore(this, run.run_id, stageId, workspaceDir)),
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

  async listRuns(filter?: ListRunsFilter): Promise<RunSummary[]> {
    const rows = [...this.runs.values()]
      .filter((run) => filter?.status === undefined || run.status === filter.status)
      .filter((run) => filter?.since === undefined || run.created_at >= filter.since)
      .filter((run) => this.matchesPipeline(run, filter?.pipeline))
      .filter((run) => filter?.caller_id === undefined || run.caller_id === filter.caller_id)
      .filter((run) =>
        filter?.origin === "eval" ? run.origin === "eval" : filter?.origin === "any" || run.origin !== "eval",
      )
      .sort(newestFirst);
    const out: RunSummary[] = [];
    for (const run of rows) {
      const { active } = this.feedbackHistory(run.run_id);
      out.push(projectRunSummary(this.meta(run), await this.stageSnapshots(run), { active_feedback_loop: active }));
    }
    return out;
  }

  async listRunStatRows(filter: ListRunStatsFilter): Promise<RunStatRow[]> {
    return [...this.runs.values()]
      .filter((run) => run.created_at >= filter.since && run.created_at <= filter.until && run.origin !== "eval")
      .filter((run) => filter.status === undefined || run.status === filter.status)
      .filter((run) => this.matchesPipeline(run, filter.pipeline))
      .sort(oldestFirst)
      .map((run) => ({ pipeline_id: run.pipeline_id, status: run.status, created_at: run.created_at }));
  }

  async listRunOverviewRows(since: string): Promise<OverviewRunRow[]> {
    return [...this.runs.values()]
      .filter((run) => run.created_at >= since && run.origin !== "eval")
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

  async readRun(runId: string): Promise<RunDetail> {
    const run = this.run(runId);
    const meta = this.meta(run);
    const { history, active } = this.feedbackHistory(runId);
    return projectRunDetail(meta, await this.stageSnapshots(run), run.task_yaml, meta.pipeline_dag ?? null, {
      feedback_loops: history,
      active_feedback_loop: active,
    });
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

  async createFeedbackLoop(runId: string, input: CreateFeedbackLoopInput): Promise<FeedbackLoopRecord> {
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
    return this.getFeedbackLoop(runId, input.loop_id);
  }

  async getFeedbackLoop(runId: string, loopId: string): Promise<FeedbackLoopRecord> {
    return MemoryRunStore.strip(this.loopRow(runId, loopId));
  }

  async listFeedbackLoops(runId: string): Promise<FeedbackLoopRecord[]> {
    this.run(runId);
    return [...(this.loops.get(runId) ?? [])].sort(oldestFirst).map(MemoryRunStore.strip);
  }

  async updateFeedbackLoop(
    runId: string,
    loopId: string,
    patch: FeedbackLoopPatch,
    options?: { expectedState?: FeedbackLoopState },
  ): Promise<boolean> {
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

  async createFeedbackReplay(runId: string, input: CreateFeedbackReplayInput): Promise<FeedbackReplayRecord> {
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
    return this.getFeedbackReplay(runId, input.replay_id);
  }

  async getFeedbackReplay(runId: string, replayId: string): Promise<FeedbackReplayRecord> {
    return MemoryRunStore.strip(this.replayRow(runId, replayId));
  }

  async listFeedbackReplays(runId: string, loopId: string): Promise<FeedbackReplayRecord[]> {
    this.loopRow(runId, loopId);
    return (this.replays.get(runId) ?? [])
      .filter((r) => r.loop_id === loopId)
      .sort((a, b) => a.replay_number - b.replay_number)
      .map(MemoryRunStore.strip);
  }

  async updateFeedbackReplay(runId: string, replayId: string, patch: FeedbackReplayPatch): Promise<void> {
    const row = this.replayRow(runId, replayId);
    row.updated_at = new Date().toISOString();
    if (patch.status !== undefined) row.status = patch.status;
  }

  async createFeedbackReplayStagePass(
    runId: string,
    input: CreateFeedbackReplayStagePassInput,
  ): Promise<FeedbackReplayStagePassRecord> {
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

  async listFeedbackReplayStagePasses(runId: string, replayId: string): Promise<FeedbackReplayStagePassRecord[]> {
    this.replayRow(runId, replayId);
    const list = this.passes.get(this.stageKey(runId, replayId)) ?? [];
    return clone([...list].sort((a, b) => binary(a.stage_id, b.stage_id)));
  }

  async updateFeedbackReplayStagePass(
    runId: string,
    replayId: string,
    stageId: string,
    patch: FeedbackReplayStagePassPatch,
  ): Promise<void> {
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

  async createForkGeneration(runId: string, input: CreateForkGenerationInput): Promise<ForkGenerationRecord> {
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
    runId: string,
    options?: { replayId?: string; forkParentStageId?: string },
  ): Promise<ForkGenerationRecord[]> {
    this.run(runId);
    return (this.forks.get(runId) ?? [])
      .filter((g) => options?.replayId === undefined || g.replay_id === options.replayId)
      .filter((g) => options?.forkParentStageId === undefined || g.fork_parent_stage_id === options.forkParentStageId)
      .sort(oldestFirst)
      .map(MemoryRunStore.strip);
  }

  async updateForkGeneration(runId: string, generationId: string, patch: ForkGenerationPatch): Promise<void> {
    const row = this.forks.get(runId)?.find((g) => g.generation_id === generationId);
    if (!row) throw notFound("Fork generation", `${runId}/${generationId}`);
    row.updated_at = new Date().toISOString();
    if (patch.status !== undefined) row.status = patch.status;
  }

  private feedbackHistory(runId: string): { history: FeedbackLoopHistory[]; active?: FeedbackLoopRecord } {
    const loops = [...(this.loops.get(runId) ?? [])].sort(oldestFirst).map(MemoryRunStore.strip);
    const forks = [...(this.forks.get(runId) ?? [])].sort(oldestFirst).map(MemoryRunStore.strip);
    const firstPass = forks.filter((g) => g.replay_id == null);
    const history: FeedbackLoopHistory[] = loops.map((loop) => ({
      loop,
      replays: (this.replays.get(runId) ?? [])
        .filter((r) => r.loop_id === loop.loop_id)
        .sort((a, b) => a.replay_number - b.replay_number)
        .map((replay) => ({
          replay: MemoryRunStore.strip(replay),
          stage_passes: clone(
            [...(this.passes.get(this.stageKey(runId, replay.replay_id)) ?? [])].sort((a, b) =>
              binary(a.stage_id, b.stage_id),
            ),
          ),
          fork_generations: forks.filter((g) => g.replay_id === replay.replay_id),
        })),
      fork_generations: firstPass,
    }));
    const active = loops
      .filter((l) => l.state === "active" || l.state === "waiting_for_human")
      .sort((a, b) => binary(b.updated_at, a.updated_at) || binary(b.created_at, a.created_at))[0];
    return { history, ...(active !== undefined ? { active } : {}) };
  }

  // ---- projects and triggers ----

  async ensureProject(absPath: string): Promise<string> {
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
    this.projects.add(normalized);
    return normalized;
  }

  async listRegisteredProjects(): Promise<string[]> {
    return [...this.projects].sort();
  }

  async upsertTrigger(input: UpsertTriggerInput): Promise<TriggerRecord> {
    const now = new Date().toISOString();
    const existing = this.triggers.get(input.id);
    if (existing) {
      existing.definition_ref = input.definitionRef;
      existing.enabled = input.enabled;
      existing.updated_at = now;
    } else {
      this.triggers.set(input.id, {
        id: input.id,
        definition_ref: input.definitionRef,
        enabled: input.enabled,
        created_at: now,
        updated_at: now,
      });
    }
    return clone(this.triggers.get(input.id)!);
  }

  async getTrigger(id: string): Promise<TriggerRecord | null> {
    return clone(this.triggers.get(id) ?? null);
  }

  async listTriggers(): Promise<TriggerRecord[]> {
    return clone([...this.triggers.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)));
  }

  private trigger(id: string): TriggerRecord {
    const row = this.triggers.get(id);
    if (!row) throw notFound("Trigger", id);
    return row;
  }

  async recordTriggerFired(id: string, runId: string): Promise<void> {
    const row = this.trigger(id);
    const now = new Date().toISOString();
    row.last_fired_at = now;
    row.last_run_id = runId;
    row.updated_at = now;
    this.fires.push({ trigger_id: id, run_id: runId, fired_at: now, seq: this.seq++ });
  }

  async recordTriggerFireFailed(id: string, failure: { code: string; message: string }): Promise<void> {
    this.fires.push({
      trigger_id: id,
      run_id: null,
      fired_at: new Date().toISOString(),
      error_code: failure.code,
      error: failure.message,
      seq: this.seq++,
    });
  }

  async listTriggerFires(triggerId: string, limit: number): Promise<TriggerFireRecord[]> {
    return this.fires
      .filter((f) => f.trigger_id === triggerId)
      .sort((a, b) => binary(b.fired_at, a.fired_at) || b.seq - a.seq)
      .slice(0, Math.max(0, limit))
      .map((f) => ({
        fired_at: f.fired_at,
        run_id: f.run_id,
        ...(f.error_code !== undefined ? { error_code: f.error_code } : {}),
        ...(f.error !== undefined ? { error: f.error } : {}),
      }));
  }

  async setTriggerNextRun(id: string, nextRunAt: string): Promise<void> {
    const row = this.trigger(id);
    row.next_run_at = nextRunAt;
    row.updated_at = new Date().toISOString();
  }

  async getTriggerAdapterState(triggerId: string, key: string): Promise<string | null> {
    return this.adapterState.get(`${triggerId}\0${key}`)?.value ?? null;
  }

  async getTriggerAdapterStateMeta(triggerId: string, key: string): Promise<{ value: string; updated_at: string } | null> {
    const row = this.adapterState.get(`${triggerId}\0${key}`);
    return row ? { ...row } : null;
  }

  async setTriggerAdapterState(triggerId: string, key: string, value: string): Promise<void> {
    this.adapterState.set(`${triggerId}\0${key}`, { value, updated_at: new Date().toISOString() });
  }

  // ---- evals: not implemented here (#238 moves them off RunStore) ----

  async createEvalRun(): Promise<never> { throw new Error(EVAL_UNSUPPORTED); }
  async insertEvalCases(): Promise<never> { throw new Error(EVAL_UNSUPPORTED); }
  async upsertEvalResult(): Promise<never> { throw new Error(EVAL_UNSUPPORTED); }
  async updateEvalRunProgress(): Promise<never> { throw new Error(EVAL_UNSUPPORTED); }
  async finishEvalRun(): Promise<never> { throw new Error(EVAL_UNSUPPORTED); }
  async getEvalRun(): Promise<never> { throw new Error(EVAL_UNSUPPORTED); }
  async getEvalRunByNumber(): Promise<never> { throw new Error(EVAL_UNSUPPORTED); }
  async listEvalRuns(): Promise<never> { throw new Error(EVAL_UNSUPPORTED); }
  async listEvalResults(): Promise<never> { throw new Error(EVAL_UNSUPPORTED); }
  async getEvalResultsForCase(): Promise<never> { throw new Error(EVAL_UNSUPPORTED); }
  async getEvalCases(): Promise<never> { throw new Error(EVAL_UNSUPPORTED); }
  async putEvalReview(): Promise<never> { throw new Error(EVAL_UNSUPPORTED); }
  async getEvalReviews(): Promise<never> { throw new Error(EVAL_UNSUPPORTED); }
  async putEvalGraderLabel(): Promise<never> { throw new Error(EVAL_UNSUPPORTED); }
  async listEvalGraderLabels(): Promise<never> { throw new Error(EVAL_UNSUPPORTED); }
  async listGradedResultKeys(): Promise<never> { throw new Error(EVAL_UNSUPPORTED); }
  async listEvalGraderLabelsForEval(): Promise<never> { throw new Error(EVAL_UNSUPPORTED); }
  async insertEvalCalibration(): Promise<never> { throw new Error(EVAL_UNSUPPORTED); }
  async listEvalCalibrations(): Promise<never> { throw new Error(EVAL_UNSUPPORTED); }
  async listFailureTypes(): Promise<never> { throw new Error(EVAL_UNSUPPORTED); }
  async recordGraderVersions(): Promise<never> { throw new Error(EVAL_UNSUPPORTED); }
  async deleteEvalRun(): Promise<never> { throw new Error(EVAL_UNSUPPORTED); }
  async listEvalSubjectRefs(): Promise<never> { throw new Error(EVAL_UNSUPPORTED); }
  async upsertEvalSuggestions(): Promise<never> { throw new Error(EVAL_UNSUPPORTED); }
  async listEvalSuggestions(): Promise<never> { throw new Error(EVAL_UNSUPPORTED); }
  async dismissEvalSuggestions(): Promise<never> { throw new Error(EVAL_UNSUPPORTED); }
  async acceptEvalSuggestions(): Promise<never> { throw new Error(EVAL_UNSUPPORTED); }
}
