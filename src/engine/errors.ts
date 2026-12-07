export type EngineErrorCode =
  | "ENGINE_UNSUPPORTED_FEATURE"
  | "ENGINE_INVALID_INPUT"
  | "ENGINE_STALLED"
  | "ENGINE_GATE_NOT_FOUND"
  | "ENGINE_GATE_ALREADY_ANSWERED"
  | "ENGINE_RUN_FINISHED";

export class EngineError extends Error {
  constructor(
    readonly code: EngineErrorCode,
    readonly details: readonly string[] = [],
  ) {
    super(details.length === 0 ? code : `${code}: ${details.join(", ")}`);
    this.name = "EngineError";
  }
}
