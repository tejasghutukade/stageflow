import { rm } from "node:fs/promises";
import { Effect } from "effect";
import type { A2aStorage } from "../a2a/storage.js";
import type { ArtifactExpiredReason } from "../artifacts/record.js";
import { runEffect } from "../effect/runEffect.js";
import { logArtifactIndexFailure } from "../runstore/artifactRetention.js";
import type { RunStore } from "../runstore/port.js";
import { RunStoreService, runStoreFromInstance } from "../runstore/runStoreEffect.js";
import { reclaimWorkspaceBinding } from "./repositoryMaterialize.js";
import type { OwnerScope } from "../owner/ownerScope.js";

/**
 * Hard-delete a run across A2A, workspace, worktree/branch, then store rows last.
 * Filesystem/git step failures are logged and do not abort the sequence (R10).
 */
export async function deleteRunEverywhere(
  store: RunStore,
  owner: OwnerScope,
  a2aStore: A2aStorage,
  runId: string,
  reason: Extract<ArtifactExpiredReason, "run_purged" | "run_deleted"> = "run_deleted",
): Promise<void> {
  try {
    await store.markIndexedArtifactsExpired(owner, runId, reason, new Date().toISOString());
  } catch (err) {
    logArtifactIndexFailure(`deleteRunEverywhere ${runId}`, err);
  }

  try {
    await a2aStore.deleteByRunId(owner, runId);
  } catch (err) {
    console.error(
      `deleteRunEverywhere: A2A cleanup failed for ${runId}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }

  let meta;
  try {
    meta = await store.readRunMeta(owner, runId);
  } catch {
    meta = undefined;
  }

  const workspaceDir = store.getWorkspaceDir(runId);
  try {
    await rm(workspaceDir, { recursive: true, force: true });
  } catch (err) {
    console.error(
      `deleteRunEverywhere: workspace rm failed for ${runId}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }

  if (meta !== undefined) {
    try {
      await reclaimWorkspaceBinding(meta);
    } catch (err) {
      console.error(
        `deleteRunEverywhere: reclaimWorkspaceBinding failed for ${runId}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  await runEffect(
    Effect.gen(function* () {
      const runStore = yield* RunStoreService;
      yield* runStore.deleteRun(owner, runId);
    }).pipe(Effect.provide(runStoreFromInstance(store))),
  );
}
