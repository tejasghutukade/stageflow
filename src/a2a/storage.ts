import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { parseObjectKey } from "../blobs/blobKey.js";
import { readBlobBytes, type BlobStore } from "../blobs/blobStore.js";
import { LocalBlobStore } from "../blobs/localBlobStore.js";
import type { OwnerScope } from "../owner/ownerScope.js";
import { resolveStoreRoot } from "../runstore/paths.js";
import { readLegacyArtifactFile, removeLegacyArtifactFile } from "./legacyArtifactFile.js";
import { MESSAGE_TOMBSTONE_RETENTION_MS, TERMINAL_RETENTION_MS } from "./limits.js";
import { isTerminalTaskState, type A2aArtifactRow, type A2aRemovedTask, type A2aStorePort, type TerminalTaskState } from "./storePort.js";

/** Blob namespace of A2A artifact content. Locally it is the `a2a-artifacts` directory the store root has always used. */
export const A2A_BLOB_NAMESPACE = "a2a-artifacts";

export type FrozenResult = {
  summary: string;
  payload?: Record<string, unknown>;
  artifacts: Array<{ name: string; mediaType?: string; bytes: Buffer }>;
};

/** The blob store A2A uses when the Host is given none: files under `<store root>/a2a-artifacts`, where they always were. */
export function defaultA2aBlobStore(rootDir: string): BlobStore {
  return new LocalBlobStore({ namespaces: { [A2A_BLOB_NAMESPACE]: () => path.join(resolveStoreRoot(rootDir), A2A_BLOB_NAMESPACE) } });
}

function artifactKey(taskId: string, artifactId: string) {
  return parseObjectKey(`${A2A_BLOB_NAMESPACE}/${taskId}/${artifactId}`);
}

/**
 * A2A rows (`A2aStorePort`) with their artifact content (`BlobStore`). Content is written before
 * the row that names it, and removed after the row is gone, so a row never names missing content.
 */
export class A2aStorage {
  constructor(
    readonly rows: A2aStorePort,
    private readonly blobs: BlobStore,
  ) {}

  /**
   * Finishes a task that is not yet terminal, exactly once. A `completed` result's artifact content
   * goes to the blob store first. When another call finished the task meanwhile, or a write fails
   * partway, the content this call wrote is removed again, so no blob is left without a row.
   */
  async finish(owner: OwnerScope, taskId: string, state: TerminalTaskState, result?: FrozenResult): Promise<void> {
    const current = await this.rows.getTask(owner, taskId);
    if (!current || isTerminalTaskState(current.state)) return;
    const artifacts: Array<Omit<A2aArtifactRow, "task_id">> = [];
    let finished = false;
    try {
      for (const artifact of result?.artifacts ?? []) {
        const artifactId = randomUUID();
        const key = artifactKey(taskId, artifactId);
        const row: Omit<A2aArtifactRow, "task_id"> = {
          artifact_id: artifactId,
          name: artifact.name,
          media_type: artifact.mediaType ?? null,
          size: artifact.bytes.length,
          blob_key: key,
          content_path: null,
          hash: createHash("sha256").update(artifact.bytes).digest("hex"),
          created_at: new Date().toISOString(),
        };
        // Recorded before the put, so a put that fails after writing part of the content is cleaned up too.
        artifacts.push(row);
        await this.blobs.put(owner, key, artifact.bytes, artifact.mediaType ? { contentType: artifact.mediaType } : undefined);
      }
      finished = await this.rows.finishTask(owner, taskId, {
        state,
        resultJson: result ? JSON.stringify({ summary: result.summary, payload: result.payload }) : null,
        artifacts,
        now: new Date().toISOString(),
      });
    } finally {
      if (!finished) await this.removeContent(owner, artifacts);
    }
  }

  /** The artifact's bytes: from the blob store, or for a row frozen before blob keys, the file it names. */
  async readArtifact(owner: OwnerScope, artifact: A2aArtifactRow): Promise<Buffer> {
    if (artifact.blob_key !== null) {
      const stream = await this.blobs.get(owner, parseObjectKey(artifact.blob_key));
      if (!stream) throw new Error("A2A artifact content is missing");
      return readBlobBytes(stream);
    }
    return readLegacyArtifactFile(artifact.content_path!);
  }

  /** Deletes the run's tasks, their rows and their artifact content. */
  async deleteByRunId(owner: OwnerScope, runId: string): Promise<{ removedTasks: number }> {
    const removed = await this.rows.deleteTasksForRun(owner, runId);
    await this.removeTaskContent(removed);
    return { removedTasks: removed.length };
  }

  /** Deletes terminal tasks (with their artifact content) and message tombstones older than the retention window. */
  async pruneExpired(
    now: Date,
    terminalRetentionMs: number = TERMINAL_RETENTION_MS,
    messageRetentionMs: number = MESSAGE_TOMBSTONE_RETENTION_MS,
  ): Promise<{ removedTasks: number; removedMessages: number }> {
    const { removedTasks, removedMessages } = await this.rows.pruneExpired(
      new Date(now.getTime() - terminalRetentionMs).toISOString(),
      new Date(now.getTime() - messageRetentionMs).toISOString(),
    );
    await this.removeTaskContent(removedTasks);
    return { removedTasks: removedTasks.length, removedMessages };
  }

  private async removeTaskContent(removed: readonly A2aRemovedTask[]): Promise<void> {
    for (const task of removed) await this.removeContent(task.owner, task.artifacts);
  }

  /**
   * Best effort, after the rows are gone: a delete that fails is logged by key and skipped, so one
   * unreachable blob never stops the rest of a sweep. The content stays until removed by hand.
   */
  private async removeContent(
    owner: OwnerScope,
    artifacts: ReadonlyArray<Pick<A2aArtifactRow, "blob_key" | "content_path">>,
  ): Promise<void> {
    for (const artifact of artifacts) {
      if (artifact.blob_key !== null) {
        const key = artifact.blob_key;
        await this.blobs.delete(owner, parseObjectKey(key)).catch((error: unknown) => {
          console.error(`A2A artifact content not removed (${key}): ${error instanceof Error ? error.message : String(error)}`);
        });
      } else if (artifact.content_path !== null) {
        await removeLegacyArtifactFile(artifact.content_path);
      }
    }
  }
}
