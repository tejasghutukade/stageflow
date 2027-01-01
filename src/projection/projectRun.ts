import type {
  FeedbackLoopHistory,
  FeedbackLoopRecord,
  RunBindingDetail,
  RunDetail,
  StageSnapshot,
} from "../runstore/port.js";
import type {
  PipelineTrackProjection,
  RunSummary,
} from "../runstore/port.js";
import type { AskOperatorPrompt } from "../tools/askOperator.js";
import type { StageEnvelope } from "../types/envelope.js";

export type StageProjection = {
  stage_id: string;
  status: StageSnapshot["status"];
  envelope: {
    status: StageEnvelope["status"];
    summary: string;
    artifacts: string[];
    payload?: Record<string, unknown>;
    fork_choice?: string[];
    feedback_loop?: StageEnvelope["feedback_loop"];
  } | null;
  artifacts: string[];
  last_at?: string;
  pending_prompt?: AskOperatorPrompt;
  definition_id?: string;
  cost_usd?: number;
};

export type RunProjection = {
  run_id: string;
  pipeline_id: string;
  task_id?: string;
  pipeline_path?: string;
  task_path?: string;
  project_root?: string;
  catalog_revision: string | null;
  status: RunDetail["status"];
  created_at: string;
  updated_at?: string;
  binding: RunBindingDetail;
  stages: StageProjection[];
  pipeline_track: PipelineTrackProjection;
  waiting_stage_id?: RunSummary["waiting_stage_id"];
  waiting_stage_ids?: RunSummary["waiting_stage_ids"];
  waiting_summary?: RunSummary["waiting_summary"];
  waiting_kind?: RunSummary["waiting_kind"];
  waiting_prompt_id?: RunSummary["waiting_prompt_id"];
  waiting_artifacts?: RunSummary["waiting_artifacts"];
  waiting_questions?: RunSummary["waiting_questions"];
  failed_stage_id?: RunSummary["failed_stage_id"];
  failed_reason?: RunSummary["failed_reason"];
  failed_provider_error?: RunSummary["failed_provider_error"];
  failed_by?: RunSummary["failed_by"];
  active_feedback_loop?: FeedbackLoopRecord;
  feedback_loops: FeedbackLoopHistory[];
  total_cost_usd?: number;
  total_tokens?: number;
};

export function projectRun(detail: RunDetail): RunProjection {
  return {
    run_id: detail.run_id,
    pipeline_id: detail.pipeline_id,
    task_id: detail.task_id,
    ...(detail.pipeline_path !== undefined
      ? { pipeline_path: detail.pipeline_path }
      : {}),
    ...(detail.task_path !== undefined ? { task_path: detail.task_path } : {}),
    ...(detail.project_root !== undefined
      ? { project_root: detail.project_root }
      : {}),
    catalog_revision: detail.catalog_revision ?? null,
    status: detail.status,
    created_at: detail.created_at,
    updated_at: detail.updated_at,
    binding: detail.binding,
    pipeline_track: detail.pipeline_track,
    ...(detail.waiting_stage_id !== undefined
      ? { waiting_stage_id: detail.waiting_stage_id }
      : {}),
    ...(detail.waiting_stage_ids !== undefined
      ? { waiting_stage_ids: detail.waiting_stage_ids }
      : {}),
    ...(detail.waiting_summary !== undefined
      ? { waiting_summary: detail.waiting_summary }
      : {}),
    ...(detail.waiting_kind !== undefined
      ? { waiting_kind: detail.waiting_kind }
      : {}),
    ...(detail.waiting_prompt_id !== undefined
      ? { waiting_prompt_id: detail.waiting_prompt_id }
      : {}),
    ...(detail.waiting_artifacts !== undefined
      ? { waiting_artifacts: detail.waiting_artifacts }
      : {}),
    ...(detail.waiting_questions !== undefined
      ? { waiting_questions: detail.waiting_questions }
      : {}),
    ...(detail.failed_stage_id !== undefined
      ? { failed_stage_id: detail.failed_stage_id }
      : {}),
    ...(detail.failed_provider_error !== undefined
      ? { failed_provider_error: detail.failed_provider_error }
      : {}),
    ...(detail.failed_reason !== undefined
      ? { failed_reason: detail.failed_reason }
      : {}),
    ...(detail.failed_by !== undefined ? { failed_by: detail.failed_by } : {}),
    ...(detail.active_feedback_loop !== undefined
      ? { active_feedback_loop: detail.active_feedback_loop }
      : {}),
    ...(detail.total_cost_usd !== undefined
      ? { total_cost_usd: detail.total_cost_usd }
      : {}),
    ...(detail.total_tokens !== undefined ? { total_tokens: detail.total_tokens } : {}),
    feedback_loops: detail.feedback_loops ?? [],
    stages: detail.stages.map((stage) => ({
      stage_id: stage.stage_id,
      status: stage.status,
      envelope: stage.envelope
        ? {
            status: stage.envelope.status,
            summary: stage.envelope.summary,
            artifacts: stage.envelope.artifacts,
            ...(stage.envelope.payload !== undefined
              ? { payload: stage.envelope.payload }
              : {}),
            ...(stage.envelope.fork_choice !== undefined
              ? { fork_choice: stage.envelope.fork_choice }
              : {}),
            ...(stage.envelope.feedback_loop !== undefined
              ? { feedback_loop: stage.envelope.feedback_loop }
              : {}),
          }
        : null,
      artifacts: stage.artifacts,
      last_at: stage.last_at,
      ...(stage.pending_prompt
        ? { pending_prompt: stage.pending_prompt }
        : {}),
      ...(stage.definition_id !== undefined
        ? { definition_id: stage.definition_id }
        : {}),
      ...(stage.cost_usd !== undefined ? { cost_usd: stage.cost_usd } : {}),
    })),
  };
}
