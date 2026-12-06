import { Effect } from "effect";
import { runEffect } from "../effect/runEffect.js";
import type { RunStore } from "../runstore/port.js";
import type { StageProcessLauncher } from "./stageProcessLauncher.js";
import { markStageInterrupted, syncRunStatusFromStages } from "./stageRecovery.js";

export type StageDrainPorts = {
  store: RunStore;
  launcher: StageProcessLauncher | undefined;
  haltAll: () => void;
};

export async function drainActiveStages(
  ports: StageDrainPorts,
  options: { deadlineMs: number; isEscalated?: () => boolean },
): Promise<{ forced: boolean }> {
  ports.haltAll();

  const launcher = ports.launcher;
  if (launcher === undefined || launcher.activeCount() === 0) {
    return { forced: false };
  }

  const previouslyActive = launcher.getActiveStageProcesses();
  const seenRuns = new Set<string>();
  for (const { runId, stageId } of previouslyActive) {
    await markStageInterrupted({
      store: ports.store,
      runId,
      stageId,
      reason: "host_shutdown",
      status: "interrupted",
    });
    seenRuns.add(runId);
  }
  for (const runId of seenRuns) {
    await syncRunStatusFromStages(ports.store, runId).catch(() => undefined);
  }

  launcher.signalAllActive("SIGTERM");

  while (
    launcher.activeCount() > 0 &&
    Date.now() < options.deadlineMs &&
    !(options.isEscalated?.() ?? false)
  ) {
    await runEffect(Effect.sleep(25));
  }

  const remaining = launcher.getActiveStageProcesses();
  if (remaining.length === 0) {
    return { forced: false };
  }

  launcher.signalAllActive("SIGKILL");
  const killWaitUntil = Date.now() + 500;
  while (launcher.activeCount() > 0 && Date.now() < killWaitUntil) {
    await runEffect(Effect.sleep(25));
  }

  return { forced: true };
}
