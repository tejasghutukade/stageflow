export type EngineErrorCode =
  | "ENGINE_UNSUPPORTED_FEATURE"
  | "ENGINE_INVALID_INPUT"
  | "ENGINE_STALLED";

export class EngineError extends Error {
  constructor(
    readonly code: EngineErrorCode,
    readonly details: readonly string[] = [],
  ) {
    super(details.length === 0 ? code : `${code}: ${details.join(", ")}`);
    this.name = "EngineError";
  }
}
