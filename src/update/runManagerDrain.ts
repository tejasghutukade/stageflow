import type { RunManager } from "../runtime/runManager.js";
import type { UpdateDrain } from "./apply.js";

export type { UpdateDrain };

export function drainFromRunManager(manager: RunManager): UpdateDrain {
  return {
    pause: () => manager.pauseForUpdate(),
    resume: () => manager.resumeAfterUpdate(),
    // In-process stages have no worker process; a run with a live scheduler still counts.
    activeStageCount: () => Math.max(manager.getHealth().activeStageProcesses, manager.getActiveCount()),
  };
}
