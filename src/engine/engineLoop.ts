import { Effect } from "effect";
import { runEffect } from "../effect/runEffect.js";
import type { OwnerScope } from "../owner/ownerScope.js";
import type { StageEnvelope } from "../types/envelope.js";
import { decide, foldRunState, type EnginePipeline } from "./decide.js";
import { EngineError } from "./errors.js";
import { RunEventStoreError, type RunEventStore } from "./eventStore.js";
import type { NewRunEvent, RunEvent, StoredRunEvent } from "./events.js";
import { unsupportedEngineFeatures } from "./support.js";

export interface StageExecutorPort {
  /**
   * Runs one attempt. After a restart the loop calls it again for an attempt
   * that was started but never recorded an outcome, so it must tolerate a
   * repeat of the same (runId, stageInstanceId, attempt).
   */
  runAttempt(input: {
    runId: string;
    stageInstanceId: string;
    attempt: number;
    signal: AbortSignal;
  }): Promise<
    | { status: "succeeded"; envelope: StageEnvelope }
    | { status: "failed"; reason: string; code?: string }
  >;
}

export type EngineRunInput = {
  owner: OwnerScope;
  runId: string;
  pipeline: EnginePipeline;
  pipelineId: string;
  revision: string | null;
  store: RunEventStore;
  executor: StageExecutorPort;
  clock: () => string;
  maxActiveStages: number;
  signal: AbortSignal;
};

function isConflict(error: unknown): boolean {
  return error instanceof RunEventStoreError && error.code === "EVENT_SEQ_CONFLICT";
}

function preserveEngineError(cause: unknown): Error {
  if (cause instanceof RunEventStoreError || cause instanceof EngineError) return cause;
  if (cause instanceof Error) return cause;
  return new Error(String(cause));
}

async function engineAwait<A>(run: () => Promise<A>): Promise<A> {
  return runEffect(
    Effect.tryPromise({
      try: run,
      catch: preserveEngineError,
    }),
  );
}

/**
 * Drives one run from its event log: read events, `decide`, apply commands.
 * A non-empty log is continued as is, which is how a run resumes; attempts
 * that started but never finished are run again.
 *
 * If the loop itself throws, running attempts are aborted and their outcomes are
 * not recorded, so a later `runEngine` re-runs them as it would after a crash.
 *
 * The caller must run at most one `runEngine` per run at a time.
 */
export async function runEngine(
  input: EngineRunInput,
): Promise<{ status: "succeeded" | "failed" | "cancelled" }> {
  const { owner, runId, pipeline, store, executor, clock, signal } = input;
  const unsupported = unsupportedEngineFeatures(pipeline);
  if (unsupported.length > 0) throw new EngineError("ENGINE_UNSUPPORTED_FEATURE", unsupported);
  if (!Number.isInteger(input.maxActiveStages) || input.maxActiveStages < 1) {
    throw new EngineError("ENGINE_INVALID_INPUT", ["maxActiveStages"]);
  }

  const attempts = new AbortController();
  const inFlight = new Map<string, Promise<void>>();
  let fatal: unknown;
  let abandoned = false;

  const stamp = (event: RunEvent): NewRunEvent => ({ at: clock(), event });

  const appendAtTail = async (events: RunEvent[]): Promise<void> => {
    for (;;) {
      const last = await engineAwait(() => store.lastSeq(owner, runId));
      try {
        await engineAwait(() => store.append(owner, runId, last, events.map(stamp)));
        return;
      } catch (error) {
        if (!isConflict(error)) throw error;
      }
    }
  };

  const launch = (stageInstanceId: string, attempt: number): void => {
    const key = `${stageInstanceId}#${attempt}`;
    if (inFlight.has(key)) return;
    const task = (async () => {
      let outcome: RunEvent;
      try {
        const result = await executor.runAttempt({
          runId,
          stageInstanceId,
          attempt,
          signal: attempts.signal,
        });
        outcome =
          result.status === "succeeded"
            ? { type: "AttemptSucceeded", stageInstanceId, attempt, envelope: result.envelope }
            : {
                type: "AttemptFailed",
                stageInstanceId,
                attempt,
                reason: result.reason,
                ...(result.code !== undefined ? { code: result.code } : {}),
              };
      } catch {
        outcome = {
          type: "AttemptFailed",
          stageInstanceId,
          attempt,
          reason: "stage executor threw",
          code: "EXECUTOR_ERROR",
        };
      }
      if (abandoned) return;
      await appendAtTail([outcome]);
    })()
      .catch((error) => {
        fatal ??= error;
      })
      .finally(() => {
        inFlight.delete(key);
      });
    inFlight.set(key, task);
  };

  let wake: () => void = () => undefined;
  const aborted = new Promise<void>((resolve) => {
    wake = resolve;
  });
  if (signal.aborted) wake();
  else signal.addEventListener("abort", wake, { once: true });

  try {
    for (;;) {
      if (fatal !== undefined) throw fatal;
      const events: StoredRunEvent[] = await engineAwait(() => store.read(owner, runId));

      if (events.length === 0) {
        try {
          await engineAwait(() =>
            store.append(owner, runId, 0, [
            stamp({
              type: "RunStarted",
              pipelineId: input.pipelineId,
              revision: input.revision,
              dag: pipeline.dag,
            }),
            ]),
          );
        } catch (error) {
          if (!isConflict(error)) throw error;
        }
        continue;
      }

      const folded = foldRunState(events);
      if (folded.finished !== undefined) return { status: folded.finished };

      if (signal.aborted && !folded.cancelled) {
        await appendAtTail([{ type: "RunCancelled" }]);
        attempts.abort();
        continue;
      }
      if (folded.cancelled) attempts.abort();

      const orphans = [...folded.instances].filter(
        ([id, inst]) =>
          (inst.state === "running" || inst.state === "scheduled") &&
          !inFlight.has(`${id}#${inst.attempt}`),
      );
      if (orphans.length > 0) {
        if (folded.cancelled) {
          await appendAtTail(
            orphans.map(([id, inst]) => ({
              type: "AttemptFailed" as const,
              stageInstanceId: id,
              attempt: inst.attempt,
              reason: "run cancelled",
              code: "CANCELLED",
            })),
          );
        } else {
          for (const [id, inst] of orphans) launch(id, inst.attempt);
        }
        continue;
      }

      const commands = decide(pipeline, events);
      const finish = commands.find((c) => c.type === "FinishRun");
      if (finish?.type === "FinishRun") {
        await appendAtTail([{ type: "RunFinished", status: finish.status }]);
        return { status: finish.status };
      }

      let slots = input.maxActiveStages - inFlight.size;
      const batch: RunEvent[] = [];
      const toLaunch: Array<[string, number]> = [];
      for (const command of commands) {
        if (command.type === "SkipStage") {
          batch.push({
            type: "StageSkipped",
            stageInstanceId: command.stageInstanceId,
            reason: command.reason,
            ...(command.causeStageInstanceId !== undefined && {
              causeStageInstanceId: command.causeStageInstanceId,
            }),
          });
        } else if (command.type === "ScheduleStage" && slots > 0) {
          slots -= 1;
          batch.push(
            {
              type: "StageScheduled",
              stageInstanceId: command.stageInstanceId,
              attempt: command.attempt,
            },
            {
              type: "AttemptStarted",
              stageInstanceId: command.stageInstanceId,
              attempt: command.attempt,
            },
          );
          toLaunch.push([command.stageInstanceId, command.attempt]);
        }
      }

      if (batch.length > 0) {
        try {
          await engineAwait(() =>
            store.append(owner, runId, events[events.length - 1]!.seq, batch.map(stamp)),
          );
        } catch (error) {
          if (isConflict(error)) continue;
          throw error;
        }
        for (const [id, attempt] of toLaunch) launch(id, attempt);
        continue;
      }

      if (inFlight.size === 0) throw new EngineError("ENGINE_STALLED", [runId]);
      await Promise.race(signal.aborted ? [...inFlight.values()] : [...inFlight.values(), aborted]);
    }
  } catch (error) {
    abandoned = true;
    throw error;
  } finally {
    attempts.abort();
    signal.removeEventListener("abort", wake);
  }
}
