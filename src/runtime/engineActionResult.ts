import { EngineError } from "../engine/errors.js";

export type EngineActionFailure = {
  ok: false;
  reason: string;
  status: number;
  code: string;
};

/**
 * Maps a next-engine operator error onto the HTTP status and code the current
 * engine already returns for the same situation.
 */
export function engineActionFailure(error: EngineError): EngineActionFailure {
  switch (error.code) {
    case "ENGINE_RUN_FINISHED":
      return { ok: false, reason: "Run is finished and cannot be changed", status: 409, code: "run_not_retryable" };
    case "ENGINE_STAGE_NOT_RETRYABLE":
      return { ok: false, reason: "Stage is not failed", status: 409, code: "stage_not_failed" };
    case "ENGINE_STAGE_NOT_RESUMABLE":
      return { ok: false, reason: "Stage is not resumable", status: 409, code: "hitl_not_retriable" };
    case "ENGINE_STAGE_NOT_ABANDONABLE":
      return { ok: false, reason: "Stage is not running", status: 409, code: "run_not_retryable" };
    case "ENGINE_RECOVERY_NOT_PENDING":
      return { ok: false, reason: "Stage is not waiting for manual recovery", status: 409, code: "manual_recovery_required" };
    case "ENGINE_FEEDBACK_NOT_PENDING":
      return { ok: false, reason: "no feedback loop is waiting_for_human", status: 409, code: "run_not_retryable" };
    case "ENGINE_GATE_NOT_FOUND":
      return { ok: false, reason: "Gate not found", status: 404, code: "stage_not_found" };
    case "ENGINE_GATE_ALREADY_ANSWERED":
      return { ok: false, reason: "Gate is already answered", status: 409, code: "run_not_retryable" };
    case "ENGINE_UNSUPPORTED_FEATURE":
      return {
        ok: false,
        reason: `Engine does not support ${error.details.join(", ")}`,
        status: 409,
        code: "run_not_retryable",
      };
    case "ENGINE_INVALID_INPUT":
      return { ok: false, reason: error.message, status: 400, code: "config_invalid" };
    case "ENGINE_ROUTE_PORT_MISSING":
    case "ENGINE_STALLED":
      return { ok: false, reason: error.message, status: 500, code: "internal_error" };
    default:
      return { ok: false, reason: error.message, status: 500, code: "internal_error" };
  }
}
