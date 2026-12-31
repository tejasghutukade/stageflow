import type { ProviderErrorDetail } from "../types/providerError.js";
import type { StageRunResult } from "../agent/port.js";
import type { RunStageOutcome } from "./stageRunner.js";
import type { OperatorCatalog } from "./stageAttemptBootstrap.js";
import type { DerivedBindingKind } from "./stageRoots.js";
import type { OwnerScope } from "../owner/ownerScope.js";
import type { StageBuiltinToolName } from "../tools/stageToolNames.js";

export const SF_STAGE_WORKER = "SF_STAGE_WORKER";
/** The Host owner id of the Host that started the worker. */
export const SF_WORKER_HOST_OWNER = "SF_WORKER_HOST_OWNER";

export const STAGE_WORKER_EXIT = {
  SUCCEEDED: 0,
  FAILED: 1,
  WAITING: 2,
} as const;

export const PROCESS_EXIT_FORCE_MS = 1_000;

export function scheduleExitWithDrain(code: number): void {
  process.exitCode = code;
  const timer = setTimeout(() => {
    process.exit(code);
  }, PROCESS_EXIT_FORCE_MS);
  timer.unref();
}

export type StageWorkerInput = {
  /** The run's owner, from the launching Host. */
  owner: OwnerScope;
  runId: string;
  stageId: string;
  rootDir: string;
  mode?:
    | "run"
    | "resume"
    | "feedback_resume"
    | "new_session"
    | "timeout_resume";
  resumeAnswer?: unknown;
  attempt?: number;
  sessionFilePath?: string;
  operatorCatalog?: OperatorCatalog;
  skipGates?: boolean;
  env?: Record<string, string>;
  bindingKind?: DerivedBindingKind;
  /** The launching Host's limit on built-in stage tools. */
  builtinTools?: readonly StageBuiltinToolName[];
};

export type StageWorkerResult =
  | { type: "succeeded" }
  | { type: "failed"; reason: string; providerError?: ProviderErrorDetail }
  | { type: "waiting" };

export function outcomeToWorkerResult(
  outcome: RunStageOutcome,
): StageWorkerResult {
  if ("waiting" in outcome && outcome.waiting) {
    return { type: "waiting" };
  }
  const result = outcome as StageRunResult;
  if (result.ok) {
    return { type: "succeeded" };
  }
  return {
    type: "failed",
    reason: result.reason,
    ...(result.providerError !== undefined ? { providerError: result.providerError } : {}),
  };
}
