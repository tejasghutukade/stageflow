import { defineErrorTag } from "../effect/errorTag.js";
export type RunSubmission = { key: string; requestHash: string };
export type RunSubmissionRecord = RunSubmission & { runId: string };

export class RunSubmissionExistsError extends Error {
  declare readonly _tag: "RunSubmissionExistsError";
  constructor(readonly submission: RunSubmissionRecord) {
    super("Run submission already exists");
  }
}

defineErrorTag(RunSubmissionExistsError, "RunSubmissionExistsError");
