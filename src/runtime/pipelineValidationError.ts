import type { ValidationResult } from "../config/validateCatalog.js";
import { defineErrorTag } from "../effect/errorTag.js";

export class PipelineValidationError extends Error {
  declare readonly _tag: "PipelineValidationError";
  readonly result: ValidationResult;
  override readonly name = "PipelineValidationError";

  constructor(result: ValidationResult) {
    super("Pipeline validation failed");
    this.result = result;
  }
}

defineErrorTag(PipelineValidationError, "PipelineValidationError");
