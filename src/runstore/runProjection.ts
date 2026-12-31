import type { AskOperatorPrompt } from "../tools/askOperator.js";
import { deriveStatusFromStages, findUnhandledFailedStage } from "./port.js";
import type {
  CompactStage,
  FeedbackLoopHistory,
  FeedbackLoopRecord,
  FeedbackReplayRecord,
  FeedbackReplayStagePassRecord,
  ForkGenerationRecord,
  RunBindingCompact,
  RunBindingDetail,
  RunDetail,
  RunMeta,
  RunPipelineDagSnapshot,
  RunStatus,
  RunSummary,
  StageSnapshot,
} from "./port.js";
import { linearCompatDagSnapshot } from "./pipelineDagSnapshot.js";
import { syntheticPendingSnapshot } from "./syntheticStageSnapshot.js";
import { buildPipelineTrack } from "./trackProjection.js";

export { syntheticPendingSnapshot } from "./syntheticStageSnapshot.js";

export type FeedbackProjectionInput = {
  feedback_loops?: FeedbackLoopHistory[];
  active_feedback_loop?: FeedbackLoopRecord;
};

/** A run's feedback-loop rows, as a store holds them. */
export type FeedbackHistoryRows = {
  /** The run's loops, oldest first (as `RunStore.listFeedbackLoops` returns them). */
  loops: FeedbackLoopRecord[];
  /** The run's replays, any loop, any order. */
  replays: FeedbackReplayRecord[];
  /** The run's replay stage passes, any replay, any order. */
  stagePasses: FeedbackReplayStagePassRecord[];
  /** The run's fork generations, oldest first (as `RunStore.listForkGenerations` returns them). */
  forkGenerations: ForkGenerationRecord[];
};

/** Byte-order string comparison, as SQLite's BINARY collation sorts. */
export function binary(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Group a run's feedback-loop rows into `RunDetail.feedback_loops`, and pick
 * the active loop: the most recently updated one that is `active` or
 * `waiting_for_human`.
 */
export function projectFeedbackHistory(rows: FeedbackHistoryRows): Required<Pick<FeedbackProjectionInput, "feedback_loops">> &
  Pick<FeedbackProjectionInput, "active_feedback_loop"> {
  const firstPass = rows.forkGenerations.filter((g) => g.replay_id == null);
  const feedback_loops: FeedbackLoopHistory[] = rows.loops.map((loop) => ({
    loop,
    replays: rows.replays
      .filter((r) => r.loop_id === loop.loop_id)
      .sort((a, b) => a.replay_number - b.replay_number)
      .map((replay) => ({
        replay,
        stage_passes: rows.stagePasses
          .filter((p) => p.replay_id === replay.replay_id)
          .sort((a, b) => binary(a.stage_id, b.stage_id)),
        fork_generations: rows.forkGenerations.filter((g) => g.replay_id === replay.replay_id),
      })),
    fork_generations: firstPass,
  }));
  const active = rows.loops
    .filter((l) => l.state === "active" || l.state === "waiting_for_human")
    .sort((a, b) => binary(b.updated_at, a.updated_at) || binary(b.created_at, a.created_at))[0];
  return { feedback_loops, ...(active !== undefined ? { active_feedback_loop: active } : {}) };
}

export function projectRunBindingCompact(meta: RunMeta): RunBindingCompact {
  if (meta.repository != null && meta.repository !== "") {
    return {
      kind: "repository",
      repository: meta.repository,
      ...(meta.ref !== undefined ? { ref: meta.ref } : {}),
      ...(meta.resolved_sha !== undefined
        ? { resolved_sha: meta.resolved_sha }
        : {}),
    };
  }
  if (meta.checkout_root != null && meta.checkout_root !== "") {
    return {
      kind: "checkout",
      ...(meta.resolved_sha !== undefined
        ? { resolved_sha: meta.resolved_sha }
        : {}),
    };
  }
  return { kind: "unbound" };
}

export function projectRunBindingDetail(meta: RunMeta): RunBindingDetail {
  const compact = projectRunBindingCompact(meta);
  if (compact.kind === "unbound") return compact;
  if (compact.kind === "checkout") {
    return {
      ...compact,
      ...(meta.checkout_root !== undefined
        ? { checkout_root: meta.checkout_root }
        : {}),
    };
  }
  return {
    ...compact,
    ...(meta.run_branch !== undefined ? { run_branch: meta.run_branch } : {}),
    ...(meta.checkout_root !== undefined
      ? { checkout_root: meta.checkout_root }
      : {}),
  };
}

export function overlayPlannedStages(
  stageIds: string[],
  snapshots: StageSnapshot[],
  dag?: Pick<RunPipelineDagSnapshot, "nodes"> | null,
): StageSnapshot[] {
  const byId = new Map(snapshots.map((s) => [s.stage_id, s]));
  const nodeById = new Map((dag?.nodes ?? []).map((n) => [n.id, n]));
  return stageIds.map((id) => {
    const node = nodeById.get(id);
    const definitionId = node?.definition_id ?? node?.id;
    const existing = byId.get(id);
    const base = existing ?? syntheticPendingSnapshot(id, definitionId);
    if (definitionId === undefined || base.definition_id === definitionId) {
      return base;
    }
    return { ...base, definition_id: definitionId };
  });
}

export function orderStageSnapshots(
  stageIds: string[],
  snapshots: StageSnapshot[],
): StageSnapshot[] {
  return overlayPlannedStages(stageIds, snapshots);
}

function compactStages(stages: StageSnapshot[]): CompactStage[] {
  return stages.map((s) => ({
    id: s.stage_id,
    status: s.status,
    attempt_count: s.attempt_count,
    ...(s.definition_id !== undefined ? { definition_id: s.definition_id } : {}),
    ...(s.cost_usd !== undefined ? { cost_usd: s.cost_usd } : {}),
  }));
}

function totalCostUsd(stages: StageSnapshot[]): number | undefined {
  const costs = stages.map((s) => s.cost_usd).filter((c): c is number => c !== undefined);
  if (costs.length === 0) return undefined;
  return costs.reduce((sum, c) => sum + c, 0);
}

/** Every token a stage's usage counts (input, output, cache read and cache write), summed over the run's stages. */
function totalTokens(stages: StageSnapshot[]): number | undefined {
  let reported = false;
  let total = 0;
  for (const stage of stages) {
    if (stage.usage === undefined) continue;
    reported = true;
    for (const model of Object.values(stage.usage.models)) {
      total +=
        finiteCount(model.inputTokens) +
        finiteCount(model.outputTokens) +
        finiteCount(model.cacheReadInputTokens) +
        finiteCount(model.cacheCreationInputTokens);
    }
  }
  return reported ? total : undefined;
}

function finiteCount(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function waitingSummaryFromPrompt(
  prompt: AskOperatorPrompt | undefined,
): string {
  if (!prompt) return "Waiting for input";
  if (prompt.kind === "multi_question") {
    const first = prompt.questions[0]?.message?.trim();
    return first || "Waiting for input";
  }
  const message = prompt.message?.trim();
  return message || "Waiting for input";
}

function waitingFieldsFromStages(
  stages: StageSnapshot[],
): Pick<
  RunSummary,
  | "waiting_stage_id"
  | "waiting_stage_ids"
  | "waiting_summary"
  | "waiting_kind"
  | "waiting_prompt_id"
  | "waiting_artifacts"
  | "waiting_questions"
> {
  const waitingStages = stages.filter((s) => s.status === "waiting_for_input");
  if (waitingStages.length === 0) return {};
  const waiting = waitingStages[0]!;
  const prompt = waiting.pending_prompt;
  const fields: ReturnType<typeof waitingFieldsFromStages> = {
    waiting_stage_id: waiting.stage_id,
    waiting_stage_ids: waitingStages.map((s) => s.stage_id),
    waiting_summary: waitingSummaryFromPrompt(prompt),
  };
  if (prompt) {
    fields.waiting_kind = prompt.kind;
    fields.waiting_prompt_id = prompt.id;
    if (prompt.kind === "artifact_backed") {
      fields.waiting_artifacts = prompt.artifacts;
    }
    if (prompt.kind === "multi_question") {
      fields.waiting_questions = prompt.questions.map((q) => q.message);
    }
  }
  return fields;
}

function failedFieldsFromStages(
  stages: StageSnapshot[],
  dag?: Pick<RunPipelineDagSnapshot, "nodes"> | null,
): Pick<RunSummary, "failed_stage_id" | "failed_reason" | "failed_provider_error" | "failed_by"> {
  const failed = findUnhandledFailedStage(stages, dag);
  if (!failed) return {};
  let failed_reason: string | undefined;
  let failed_provider_error: RunSummary["failed_provider_error"];
  let failed_by: RunSummary["failed_by"];
  for (const ev of failed.events) {
    if (ev.event !== "failed") continue;
    failed_reason = ev.reason;
    failed_provider_error = ev.provider_error;
    failed_by = ev.actor ? { ...ev.actor, ...(ev.at !== undefined ? { at: ev.at } : {}) } : undefined;
  }
  return {
    failed_stage_id: failed.stage_id,
    ...(failed_reason !== undefined ? { failed_reason } : {}),
    ...(failed_provider_error !== undefined ? { failed_provider_error } : {}),
    ...(failed_by !== undefined ? { failed_by } : {}),
  };
}

function resolveListedStatus(
  stages: StageSnapshot[],
  meta: RunMeta,
  dag?: Pick<RunPipelineDagSnapshot, "nodes"> | null,
): RunStatus {
  if (stages.length === 0) return meta.status ?? "created";
  const derived = deriveStatusFromStages(stages, dag, meta.status);
  if (meta.status === "succeeded" && derived === "running") {
    const hasActiveStage = stages.some(
      (s) => s.status === "running" || s.status === "waiting_for_input",
    );
    if (!hasActiveStage) return "succeeded";
  }
  return derived;
}

export function projectRunSummary(
  meta: RunMeta,
  stages: StageSnapshot[],
  feedback?: Pick<FeedbackProjectionInput, "active_feedback_loop">,
): RunSummary {
  const dag = meta.pipeline_dag;
  const waiting = waitingFieldsFromStages(stages);
  const cost = totalCostUsd(stages);
  const tokens = totalTokens(stages);
  if (
    feedback?.active_feedback_loop?.state === "waiting_for_human" &&
    waiting.waiting_stage_id !== undefined &&
    waiting.waiting_kind === undefined
  ) {
    waiting.waiting_kind = "feedback_loop_decision";
    if (waiting.waiting_summary === undefined || waiting.waiting_summary === "Waiting for input") {
      waiting.waiting_summary =
        "Feedback loop limit reached — extend, continue, or abandon";
    }
  }
  return {
    run_id: meta.run_id,
    pipeline_id: meta.pipeline_id,
    task_id: meta.task_id,
    ...(meta.pipeline_path !== undefined ? { pipeline_path: meta.pipeline_path } : {}),
    ...(meta.task_path !== undefined ? { task_path: meta.task_path } : {}),
    ...(meta.project_root !== undefined ? { project_root: meta.project_root } : {}),
    ...(meta.pipeline_source !== undefined
      ? { pipeline_source: meta.pipeline_source }
      : {}),
    status: resolveListedStatus(stages, meta, dag),
    created_at: meta.created_at,
    updated_at: meta.updated_at,
    binding: projectRunBindingCompact(meta),
    stages: compactStages(stages),
    ...waiting,
    ...failedFieldsFromStages(stages, dag),
    ...(feedback?.active_feedback_loop !== undefined
      ? { active_feedback_loop: feedback.active_feedback_loop }
      : {}),
    ...(cost !== undefined ? { total_cost_usd: cost } : {}),
    ...(tokens !== undefined ? { total_tokens: tokens } : {}),
    ...(meta.cancel_reason !== undefined
      ? { cancel_reason: meta.cancel_reason }
      : {}),
    ...(meta.finished_at !== undefined ? { finished_at: meta.finished_at } : {}),
    ...(meta.slimmed_at !== undefined ? { slimmed_at: meta.slimmed_at } : {}),
    ...(meta.disk_bytes !== undefined ? { disk_bytes: meta.disk_bytes } : {}),
    ...(meta.disk_measured_at !== undefined
      ? { disk_measured_at: meta.disk_measured_at }
      : {}),
  };
}

export function projectRunDetail(
  meta: RunMeta,
  stages: StageSnapshot[],
  task_yaml: string,
  dagSnapshot?: RunPipelineDagSnapshot | null,
  feedback?: FeedbackProjectionInput,
): RunDetail {
  const dag = dagSnapshot ?? meta.pipeline_dag ?? null;
  const ordered = dag
    ? overlayPlannedStages(dag.stage_ids, stages, dag)
    : stages;
  const summary = projectRunSummary(
    dag ? { ...meta, pipeline_dag: dag } : meta,
    ordered,
    { active_feedback_loop: feedback?.active_feedback_loop },
  );
  const snapshot = dag ?? linearCompatDagSnapshot(ordered.map((s) => s.stage_id));
  const pipeline_track = buildPipelineTrack({
    dagSnapshot: snapshot,
    stages: ordered,
    runStatus: summary.status,
  });
  return {
    ...summary,
    binding: projectRunBindingDetail(dag ? { ...meta, pipeline_dag: dag } : meta),
    task_yaml,
    stages: ordered,
    pipeline_track,
    feedback_loops: feedback?.feedback_loops ?? [],
    ...(meta.config_origins !== undefined && meta.config_origins.length > 0
      ? { config_origins: meta.config_origins }
      : {}),
    ...(meta.caller_id !== undefined ? { caller_id: meta.caller_id } : {}),
    ...(meta.run_manifest !== undefined
      ? { run_manifest: meta.run_manifest }
      : {}),
    catalog_revision: meta.catalog_revision ?? null,
  };
}
