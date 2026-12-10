import { defineErrorTag } from "../effect/errorTag.js";

export type EngineErrorCode =
  | "ENGINE_UNSUPPORTED_FEATURE"
  | "ENGINE_INVALID_INPUT"
  | "ENGINE_STALLED"
  | "ENGINE_GATE_NOT_FOUND"
  | "ENGINE_GATE_ALREADY_ANSWERED"
  | "ENGINE_RUN_FINISHED"
  | "ENGINE_STAGE_NOT_RETRYABLE"
  | "ENGINE_STAGE_NOT_RESUMABLE"
  | "ENGINE_STAGE_NOT_ABANDONABLE"
  | "ENGINE_RECOVERY_NOT_PENDING"
  | "ENGINE_FEEDBACK_NOT_PENDING"
  | "ENGINE_ROUTE_PORT_MISSING";

export class EngineError extends Error {
  declare readonly _tag: "EngineError";
  constructor(
    readonly code: EngineErrorCode,
    readonly details: readonly string[] = [],
  ) {
    super(details.length === 0 ? code : `${code}: ${details.join(", ")}`);
    this.name = "EngineError";
  }
}

defineErrorTag(EngineError, "EngineError");
