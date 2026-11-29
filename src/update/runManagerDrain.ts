import type { RunManager } from "../runtime/runManager.js";
import type { UpdateDrain } from "./apply.js";

export type { UpdateDrain };

export function drainFromRunManager(manager: RunManager): UpdateDrain {
  return {
    pause: () => manager.pauseForUpdate(),
    resume: () => manager.resumeAfterUpdate(),
    activeStageCount: () => manager.getHealth().activeStageProcesses,
  };
}
