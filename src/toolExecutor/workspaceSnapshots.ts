import type { OwnerScope } from "../owner/ownerScope.js";
import { defineErrorTag } from "../effect/errorTag.js";
import type { ToolWorkspace } from "./types.js";

export type WorkspaceSnapshotErrorCode = "SNAPSHOT_NOT_FOUND" | "SNAPSHOT_IO";

/** Carries a code and the run id. Never carries file names or content. */
export class WorkspaceSnapshotError extends Error {
  declare readonly _tag: "WorkspaceSnapshotError";
  constructor(
    readonly code: WorkspaceSnapshotErrorCode,
    readonly runId: string,
    options?: { cause?: unknown },
  ) {
    super(`${code}: run ${runId}`, options);
    this.name = "WorkspaceSnapshotError";
  }
}

defineErrorTag(WorkspaceSnapshotError, "WorkspaceSnapshotError");

/**
 * Lets a run that is waiting release its workspace and get it back before it continues.
 *
 * - Repeat calls are safe: `snapshot` twice for the same state, `restore` twice, or `discard` of a
 *   missing id never fails and never duplicates. After a crash the engine may call again.
 * - After `snapshot` the caller does not use the workspace until `restore` returns. `restore` may
 *   return a different `root`; callers use the workspace it returns.
 * - Errors are `WorkspaceSnapshotError` (`SNAPSHOT_NOT_FOUND`, `SNAPSHOT_IO`) and carry the run id.
 * - Owner B cannot restore or discard owner A's snapshots.
 */
export interface WorkspaceSnapshots {
  snapshot(owner: OwnerScope, input: { runId: string; workspace: ToolWorkspace }): Promise<{ snapshotId: string }>;
  restore(owner: OwnerScope, input: { runId: string; snapshotId: string }): Promise<{ workspace: ToolWorkspace }>;
  discard(owner: OwnerScope, input: { runId: string; snapshotId: string }): Promise<void>;
}

/** Keeps the workspace on disk, so there is nothing to copy. */
export class LocalWorkspaceSnapshots implements WorkspaceSnapshots {
  private readonly workspaces = new Map<string, ToolWorkspace>();

  private slot(owner: OwnerScope, runId: string): string {
    return `${owner.id}\0${runId}`;
  }

  async snapshot(owner: OwnerScope, input: { runId: string; workspace: ToolWorkspace }): Promise<{ snapshotId: string }> {
    this.workspaces.set(this.slot(owner, input.runId), input.workspace);
    return { snapshotId: `local:${input.runId}` };
  }

  async restore(owner: OwnerScope, input: { runId: string; snapshotId: string }): Promise<{ workspace: ToolWorkspace }> {
    const workspace = this.workspaces.get(this.slot(owner, input.runId));
    if (workspace === undefined || input.snapshotId !== `local:${input.runId}`) {
      throw new WorkspaceSnapshotError("SNAPSHOT_NOT_FOUND", input.runId);
    }
    return { workspace };
  }

  async discard(): Promise<void> {}
}

/**
 * Binds an implementation to the run's current workspace, as the engine's port expects. `restore`
 * updates `holder.current`, so the caller reads the workspace to use from there.
 */
export function bindWorkspaceSnapshots(
  snapshots: WorkspaceSnapshots,
  holder: { current: ToolWorkspace },
): {
  snapshot(owner: OwnerScope, input: { runId: string }): Promise<{ snapshotId: string }>;
  restore(owner: OwnerScope, input: { runId: string; snapshotId: string }): Promise<void>;
  discard(owner: OwnerScope, input: { runId: string; snapshotId: string }): Promise<void>;
} {
  return {
    snapshot: (owner, input) => snapshots.snapshot(owner, { runId: input.runId, workspace: holder.current }),
    restore: async (owner, input) => {
      holder.current = (await snapshots.restore(owner, input)).workspace;
    },
    discard: (owner, input) => snapshots.discard(owner, input),
  };
}
