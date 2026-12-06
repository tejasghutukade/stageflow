import type { ValidationFinding } from "../config/validateCatalog.js";
import type { EvalErrorCode } from "./constants.js";
import { defineErrorTag } from "../effect/errorTag.js";

export class EvalRunError extends Error {
  declare readonly _tag: "EvalRunError";
  constructor(
    readonly code: EvalErrorCode,
    message: string,
    readonly findings?: ValidationFinding[],
  ) {
    super(message);
    this.name = "EvalRunError";
  }
}

defineErrorTag(EvalRunError, "EvalRunError");
