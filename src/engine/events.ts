import { z } from "zod";
import { PROVIDER_ERROR_CLASSES } from "../types/providerError.js";
import type { StageEnvelope } from "../types/envelope.js";
import { STAGE_GATE_KINDS } from "../types/stage.js";
import type { RunPipelineDagSnapshot } from "../runstore/port.js";

export const RUN_EVENT_VERSION = 1 as const;

const nonEmpty = z.string().min(1);
const attempt = z.number().int().min(1);

const dagSchema = z.custom<RunPipelineDagSnapshot>(
  (value) => typeof value === "object" && value !== null && !Array.isArray(value),
  "dag must be an object",
);

const envelopeSchema = z.custom<StageEnvelope>((value) => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const e = value as Record<string, unknown>;
  return (
    (e.status === "success" || e.status === "failure") &&
    typeof e.summary === "string" &&
    Array.isArray(e.artifacts) &&
    e.artifacts.every((a) => typeof a === "string")
  );
}, "envelope must be a stage envelope");

const gateKind = z.enum(STAGE_GATE_KINDS);

/** Who made an operator's change. Optional, so older logs still parse; `decide` ignores it. */
const actor = z
  .object({
    caller_id: z.string().nullable(),
    surface: z.enum(["mcp", "rest", "cli", "a2a", "webhook", "trigger", "schedule", "agent", "eval", "hosted", "system"]),
    client: z.enum(["console", "cli"]).optional(),
    actor_id: z.string().optional(),
    actor_name: z.string().optional(),
  })
  .optional();

const providerErrorSchema = z.object({
  class: z.enum(PROVIDER_ERROR_CLASSES),
  status: z.number().int().optional(),
  code: z.string().optional(),
  cause_codes: z.array(z.string()).optional(),
  request_id: z.string().optional(),
  provider: z.string(),
  model: z.string(),
  retries_used: z.number().int().optional(),
  zero_usage: z.boolean(),
});

export const runEventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("RunStarted"),
    pipelineId: nonEmpty,
    revision: z.string().min(1).nullable(),
    dag: dagSchema,
  }),
  z.object({ type: z.literal("StageScheduled"), stageInstanceId: nonEmpty, attempt }),
  z.object({ type: z.literal("AttemptStarted"), stageInstanceId: nonEmpty, attempt }),
  z.object({
    type: z.literal("AttemptSucceeded"),
    stageInstanceId: nonEmpty,
    attempt,
    envelope: envelopeSchema,
  }),
  z.object({
    type: z.literal("AttemptFailed"),
    stageInstanceId: nonEmpty,
    attempt,
    reason: z.string(),
    code: z.string().optional(),
    providerError: providerErrorSchema.optional(),
  }),
  z.object({
    type: z.literal("StageSkipped"),
    stageInstanceId: nonEmpty,
    reason: z.enum(["route_not_taken", "join_stalled", "upstream_failed", "operator", "superseded"]),
    causeStageInstanceId: nonEmpty.optional(),
  }),
  z.object({
    type: z.literal("VerifyFailed"),
    stageInstanceId: nonEmpty,
    attempt,
    reason: z.string(),
    failedChecks: z.unknown().optional(),
  }),
  z.object({
    type: z.literal("RetryRequested"),
    stageInstanceId: nonEmpty,
    requestedBy: z.enum(["operator", "api"]),
    actor,
  }),
  z.object({
    type: z.literal("RecoveryDecided"),
    stageInstanceId: nonEmpty,
    action: z.enum(["retry", "stop"]),
    guidance: z.string().optional(),
    actor,
  }),
  z.object({
    type: z.literal("ResumeRequested"),
    stageInstanceId: nonEmpty,
    attempt,
    actor,
  }),
  z.object({
    type: z.literal("StageAbandoned"),
    stageInstanceId: nonEmpty,
    actor,
  }),
  z.object({
    type: z.literal("RunReopened"),
    reason: z.enum(["retry", "recover", "resume"]),
    actor,
  }),
  z.object({
    type: z.literal("GateOpened"),
    stageInstanceId: nonEmpty,
    attempt,
    gateId: nonEmpty,
    kind: gateKind,
    prompt: z.unknown().optional(),
  }),
  z.object({ type: z.literal("GateAnswered"), gateId: nonEmpty, answer: z.unknown(), actor }),
  z.object({
    type: z.literal("LoopSendBackAccepted"),
    sourceId: nonEmpty,
    sourceAttempt: attempt,
    targetId: nonEmpty,
    loopId: nonEmpty,
    replayId: nonEmpty,
    replayNumber: z.number().int().min(1),
  }),
  z.object({
    type: z.literal("LoopContinued"),
    sourceId: nonEmpty,
    sourceAttempt: attempt,
    loopId: nonEmpty,
    by: z.enum(["envelope", "operator"]),
  }),
  z.object({
    type: z.literal("AttemptRejectedAfterSuccess"),
    stageInstanceId: nonEmpty,
    attempt,
    code: z.enum(["FEEDBACK_MAX_REPLAYS", "FEEDBACK_LOOP_ACTIVE", "CLONE_MINT_FAILED"]),
    reason: z.string(),
  }),
  z.object({
    type: z.literal("FeedbackLoopParked"),
    sourceId: nonEmpty,
    sourceAttempt: attempt,
    loopId: nonEmpty,
    targetId: nonEmpty,
  }),
  z.object({
    type: z.literal("FeedbackLoopDecided"),
    sourceId: nonEmpty,
    loopId: nonEmpty,
    decision: z.enum(["extend", "continue", "abandon"]),
    reason: z.string().optional(),
    actor,
  }),
  z.object({
    type: z.literal("InstancesMinted"),
    emitterId: nonEmpty,
    emitterAttempt: attempt,
    catalogChildId: nonEmpty,
    instanceIds: z.array(nonEmpty),
  }),
  z.object({
    type: z.literal("FunctionRouteSelected"),
    stageInstanceId: nonEmpty,
    attempt: attempt.optional(),
    nextStageIds: z.array(nonEmpty),
  }),
  z.object({
    type: z.literal("SchedulingHalted"),
    stageInstanceId: nonEmpty,
    code: z.enum(["ROUTE_IF_FIELD_MISSING", "FUNCTION_ROUTE_FAILED"]),
    reason: z.string(),
  }),
  z.object({ type: z.literal("WorkspaceSnapshotted"), snapshotId: nonEmpty }),
  z.object({ type: z.literal("WorkspaceRestored"), snapshotId: nonEmpty }),
  z.object({ type: z.literal("TimerFired"), timerId: nonEmpty }),
  z.object({ type: z.literal("RunCancelled"), reason: z.string().optional(), actor }),
  z.object({
    type: z.literal("RunFinished"),
    status: z.enum(["succeeded", "failed", "cancelled"]),
  }),
]);

export type RunEvent = z.infer<typeof runEventSchema>;
export type RunEventType = RunEvent["type"];

export type StoredRunEvent = {
  runId: string;
  seq: number;
  at: string;
  v: typeof RUN_EVENT_VERSION;
  event: RunEvent;
};

export type NewRunEvent = { at: string; event: RunEvent };

const isoUtc = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

export function isIsoUtc(value: string): boolean {
  return isoUtc.test(value) && !Number.isNaN(Date.parse(value));
}
