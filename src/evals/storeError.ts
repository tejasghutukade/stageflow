import type { EvalErrorCode } from "./constants.js";
import { defineErrorTag } from "../effect/errorTag.js";

export class EvalStoreError extends Error {
  declare readonly _tag: "EvalStoreError";
  constructor(
    readonly code: EvalErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "EvalStoreError";
  }
}

defineErrorTag(EvalStoreError, "EvalStoreError");
