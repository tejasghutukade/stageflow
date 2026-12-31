import type { BlobStore } from "../blobs/blobStore.js";
import type { OwnerScope } from "../owner/ownerScope.js";
import { acceptArtifactListedPath, buildArtifactListedPath } from "../runtime/artifactPath.js";
import { artifactBlobStore, readStoredArtifactFile } from "./store.js";
import type { ArtifactStorePort, RunFileRow } from "./storePort.js";

/** One file of a run that has a published copy. `path` is run-relative, as the run detail lists it. */
export type RunPublishedFile = {
  path: string;
  stage_id: string;
  attempt: number;
  content_hash: string | null;
  size_bytes: number | null;
};

/** The run-relative path of a file published from this attempt, or undefined when it names none. */
export function runFilePath(stageId: string, attempt: number, published: string): string | undefined {
  const accepted = acceptArtifactListedPath(published, { kind: "current_attempt", stageId, attempt });
  if (accepted === undefined) return undefined;
  if (accepted.relative.split(/[/\\]/).some((segment) => segment === ".." || segment === ".")) return undefined;
  return buildArtifactListedPath(accepted);
}

async function rows(artifacts: ArtifactStorePort, owner: OwnerScope, runId: string): Promise<RunFileRow[]> {
  return (await artifacts.listRunFiles?.(owner, runId)) ?? [];
}

/** The files of the owner's run that have a published copy, ordered by path. */
export async function listRunPublishedFiles(
  artifacts: ArtifactStorePort,
  owner: OwnerScope,
  runId: string,
): Promise<RunPublishedFile[]> {
  return (await rows(artifacts, owner, runId)).map((row) => ({
    path: row.path,
    stage_id: row.stage_id,
    attempt: row.attempt,
    content_hash: row.content_hash,
    size_bytes: row.size_bytes,
  }));
}

/**
 * The published copy of one file of the owner's run, or undefined when there is none. `blobs` is where artifact
 * content is kept; it defaults to the store the running Host uses.
 */
export async function readRunPublishedFile(
  artifacts: ArtifactStorePort,
  owner: OwnerScope,
  runId: string,
  path: string,
  blobs: BlobStore = artifactBlobStore(),
): Promise<Buffer | undefined> {
  const row = (await rows(artifacts, owner, runId)).find((file) => file.path === path);
  if (row === undefined) return undefined;
  try {
    return await readStoredArtifactFile(owner, row.storage_key, row.version, row.relative_path, blobs);
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Artifact not found: ")) return undefined;
    throw error;
  }
}
