import { getContainerLimits } from "./containerLimits.js";

export const UNLIMITED_CONCURRENCY = Number.POSITIVE_INFINITY;

export const DEFAULT_MAX_ACTIVE_STAGES_PER_RUN = UNLIMITED_CONCURRENCY;

export const MAX_ACTIVE_STAGES_PER_RUN_ENV =
  "STAGEFLOW_MAX_ACTIVE_STAGES_PER_RUN";

/** Fallback when cgroup is absent; finite so waitForCapacity is exercised. */
export const DEFAULT_MAX_ACTIVE_STAGE_PROCESSES = 4;

export const MAX_ACTIVE_STAGE_PROCESSES_ENV =
  "STAGEFLOW_MAX_ACTIVE_STAGE_PROCESSES";

export const STAGE_EXECUTION_ENV = "STAGEFLOW_STAGE_EXECUTION";

export type StageExecutionMode = "process" | "inprocess";

export const PROCESS_MODE_DEPRECATION =
  "STAGEFLOW_STAGE_EXECUTION=process is deprecated and will be removed in a later release: Pi stages run in the Host by default (inprocess). Claude and cursor/... stages keep their stage worker.";

let processModeWarned = false;
const unknownExecutionModeWarned = new Set<string>();

/**
 * How Pi stages run: `inprocess` (the default; the model loop runs in the Host, with no crash or memory isolation)
 * or `process` (a worker child process per stage; deprecated, kept for one release). Claude and Cursor stages use
 * a worker in either mode. Choosing `process` through the environment logs one deprecation line per Host process.
 */
export function readStageExecutionMode(
  env: Record<string, string | undefined> = process.env,
  override?: StageExecutionMode,
): StageExecutionMode {
  if (override !== undefined) {
    return override;
  }
  const raw = env[STAGE_EXECUTION_ENV];
  if (raw === "process") {
    if (!processModeWarned) {
      processModeWarned = true;
      console.error(`[stageflow] ${PROCESS_MODE_DEPRECATION}`);
    }
    return "process";
  }
  if (raw !== undefined && raw !== "" && raw !== "inprocess") {
    if (!unknownExecutionModeWarned.has(raw)) {
      unknownExecutionModeWarned.add(raw);
      console.error(
        `[stageflow] Unknown STAGEFLOW_STAGE_EXECUTION=${raw}; using inprocess.`,
      );
    }
  }
  return "inprocess";
}

export function readMaxActiveStagesPerRun(
  env: Record<string, string | undefined> = process.env,
  override?: number,
): number {
  if (override !== undefined) {
    if (Number.isFinite(override) && override >= 1) return Math.ceil(override);
    return DEFAULT_MAX_ACTIVE_STAGES_PER_RUN;
  }
  const raw = env[MAX_ACTIVE_STAGES_PER_RUN_ENV];
  if (raw === undefined || raw.trim() === "") {
    return DEFAULT_MAX_ACTIVE_STAGES_PER_RUN;
  }
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n < 1) {
    return DEFAULT_MAX_ACTIVE_STAGES_PER_RUN;
  }
  return n;
}

export function readMaxActiveStageProcesses(
  env: Record<string, string | undefined> = process.env,
  override?: number,
): number {
  if (override !== undefined) {
    if (Number.isFinite(override) && override >= 1) return override;
    return DEFAULT_MAX_ACTIVE_STAGE_PROCESSES;
  }
  const raw = env[MAX_ACTIVE_STAGE_PROCESSES_ENV];
  if (raw === undefined || raw.trim() === "") {
    return getContainerLimits().maxActiveStageProcesses;
  }
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n < 1) {
    return DEFAULT_MAX_ACTIVE_STAGE_PROCESSES;
  }
  return n;
}
