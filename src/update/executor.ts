import type { UpdateLaunchSpec } from "./launchSpec.js";

export type UpdateHandOff = {
  updateId: string;
  updateDir: string;
  launch: UpdateLaunchSpec;
};

export interface UpdateExecutor {
  handOff(request: UpdateHandOff): Promise<void> | void;
}

export class RecordingUpdateExecutor implements UpdateExecutor {
  readonly calls: UpdateHandOff[] = [];

  handOff(request: UpdateHandOff): void {
    this.calls.push({
      updateId: request.updateId,
      updateDir: request.updateDir,
      launch: {
        argv: [...request.launch.argv],
        cwd: request.launch.cwd,
        mode: request.launch.mode,
      },
    });
  }
}

export class PendingUpdateExecutor implements UpdateExecutor {
  handOff(): void {}
}
