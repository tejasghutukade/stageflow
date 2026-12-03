import { Effect } from "effect";
import { runEffect } from "../effect/runEffect.js";
import { RunStoreService, runStoreFromInstance } from "../runstore/runStoreEffect.js";
import type { RunStore, StageLogEvent } from "../runstore/port.js";
import { deriveStatusFromStages } from "../runstore/port.js";
import { refreshRunDiskUsage } from "../runstore/diskUsage.js";
import { finaliseStoredRunManifest } from "../runstore/runManifest.js";
import { deriveExecutionPatchFromEvent } from "../runstore/stageExecution.js";
import { reclaimWorkspaceOnRunSucceeded } from "./repositoryMaterialize.js";
import {
  attemptContext,
  type StageAttemptContext,
} from "./stageAttemptContext.js";

export const OPERATOR_CANCEL_REASON =
  "process_interrupted: operator cancelled run";

export async function markStageInterrupted(options: {
  store: RunStore;
  runId: string;
  stageId: string;
  reason: string;
  status: "failed" | "interrupted";
  attemptCtx?: StageAttemptContext;
}): Promise<void> {
  const { store, runId, stageId, reason, status, attemptCtx } = options;

  let attemptNum: number;
  let attemptOpt: { attempt: number } | undefined;

  if (attemptCtx !== undefined) {
    attemptNum = attemptCtx.attempt;
    attemptOpt = attemptCtx.eventOptions();
  } else {
    const latest = await store.getLatestStageExecution(runId, stageId);
    if (latest !== null) {
      attemptNum = latest.attempt;
      attemptOpt = attemptContext(latest.attempt).eventOptions();
    } else {
      attemptNum = 1;
      attemptOpt = undefined;
    }
  }

  const event: StageLogEvent =
    status === "interrupted"
      ? { event: "interrupted", reason }
      : { event: "failed", reason };
  await store.appendStageEvent(runId, stageId, event, attemptOpt);

  try {
    const execution = await store.getStageExecution(runId, stageId, attemptNum);
    const patch = deriveExecutionPatchFromEvent(event, execution);
    if (Object.keys(patch).length === 0) return;
    await store.updateStageExecution(runId, stageId, attemptNum, patch);
  } catch {
    // no execution row yet
  }
}

export async function syncRunStatusFromStages(
  store: RunStore,
  runId: string,
): Promise<void> {
  const meta = await store.readRunMeta(runId);
  const run = await store.readRun(runId);
  const derived = deriveStatusFromStages(run.stages, meta.pipeline_dag, meta.status);
  if (meta.status === "succeeded" && derived !== "running") return;
  if ((meta.status ?? "created") !== derived) {
    await runEffect(
      Effect.gen(function* () {
        const runStore = yield* RunStoreService;
        yield* runStore.updateRunStatus(runId, derived);
      }).pipe(Effect.provide(runStoreFromInstance(store))),
    );
    if (
      derived === "succeeded" ||
      derived === "failed" ||
      derived === "cancelled"
    ) {
      await finaliseStoredRunManifest(store, runId).catch(() => undefined);
      await refreshRunDiskUsage(store, runId).catch(() => undefined);
    }
    if (derived === "succeeded") {
      await reclaimWorkspaceOnRunSucceeded(store, runId);
    }
  }
}
