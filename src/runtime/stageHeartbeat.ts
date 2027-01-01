import { Effect, Fiber } from "effect";
import { unrefSleep } from "../effect/time.js";
import type { Logger } from "../logging/logger.js";
import { stageStatusFromEvents, type RunStore, type StageLogEvent } from "../runstore/port.js";

export const STAGEFLOW_STAGE_HEARTBEAT_SECONDS = "STAGEFLOW_STAGE_HEARTBEAT_SECONDS";
export const DEFAULT_STAGE_HEARTBEAT_SECONDS = 60;
const MAX_STAGE_HEARTBEAT_SECONDS = 86_400;

export function parseStageHeartbeatSeconds(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (!/^(0|[1-9]\d*)$/.test(trimmed)) return undefined;
  const seconds = Number(trimmed);
  return seconds <= MAX_STAGE_HEARTBEAT_SECONDS ? seconds : undefined;
}

export function resolveStageHeartbeatMs(env: NodeJS.ProcessEnv): number {
  const raw = env[STAGEFLOW_STAGE_HEARTBEAT_SECONDS];
  if (raw === undefined) return DEFAULT_STAGE_HEARTBEAT_SECONDS * 1000;
  const seconds = parseStageHeartbeatSeconds(raw);
  if (seconds === undefined) {
    throw new Error(`Invalid value for ${STAGEFLOW_STAGE_HEARTBEAT_SECONDS}: ${JSON.stringify(raw)}`);
  }
  return seconds * 1000;
}

function toolInFlight(events: readonly StageLogEvent[]): string | undefined {
  const open = new Map<string, string>();
  for (const event of events) {
    if (event.event === "tool_start") open.set(event.toolCallId ?? event.toolName, event.toolName);
    else if (event.event === "tool_end") open.delete(event.toolCallId ?? event.toolName);
    else if (event.event === "agent_start" || event.event === "agent_end") open.clear();
  }
  // The longest-running one: that is the call that makes a stage look hung.
  return open.values().next().value;
}

export type StageHeartbeatOptions = {
  /** `0` turns the heartbeat off. */
  intervalMs: number;
  store: Pick<RunStore, "readRunOwnerAllOwners" | "readRun" | "getLatestStageExecution" | "listStageEvents">;
  /** The runs this Host is working on. */
  activeRuns: () => readonly string[];
  logger: Logger;
};

/**
 * Logs one `stage.heartbeat` line per interval for each running stage, read from
 * the run store so stages in worker processes are covered. Returns the stop function.
 */
export function startStageHeartbeat(options: StageHeartbeatOptions): () => void {
  const { intervalMs, store, logger } = options;
  if (intervalMs <= 0) return () => undefined;
  let stopped = false;

  const beatRun = async (runId: string): Promise<void> => {
    const owner = await store.readRunOwnerAllOwners(runId);
    if (owner === undefined) return;
    const run = await store.readRun(owner, runId);
    if (run.status === "cancelled") return;
    for (const { stage_id } of run.stages) {
      const execution = await store.getLatestStageExecution(owner, runId, stage_id);
      if (execution === null) continue;
      const events = await store.listStageEvents(owner, runId, stage_id, execution.attempt);
      if (stopped || stageStatusFromEvents(events) !== "running") continue;
      const last = events.at(-1);
      const startedAt = Date.parse(execution.started_at ?? events[0]?.at ?? "");
      const elapsed = Number.isFinite(startedAt) ? Math.max(0, Math.round((Date.now() - startedAt) / 1000)) : undefined;
      const tool = toolInFlight(events);
      logger.info("stage.heartbeat", `stage ${stage_id} is still running`, {
        run_id: runId,
        stage_id,
        attempt: execution.attempt,
        ...(elapsed !== undefined ? { elapsed_seconds: elapsed } : {}),
        ...(last !== undefined ? { last_activity: last.event, last_activity_at: last.at } : {}),
        ...(tool !== undefined ? { tool: tool.slice(0, 128) } : {}),
      });
    }
  };

  const beat = Effect.promise(async () => {
    for (const runId of options.activeRuns()) {
      if (stopped) return;
      // A run that cannot be read is tried again at the next interval.
      await beatRun(runId).catch(() => undefined);
    }
  });
  const fiber = Effect.runFork(Effect.forever(unrefSleep(intervalMs).pipe(Effect.andThen(beat))));

  return () => {
    stopped = true;
    Effect.runFork(Fiber.interrupt(fiber));
  };
}
