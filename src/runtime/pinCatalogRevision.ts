import path from "node:path";
import { compilePipelineRevision } from "../catalog/revision.js";
import { catalogPath, CatalogSourceError } from "../config/catalogSource.js";
import { createFileCatalogSource } from "../config/fileCatalogSource.js";
import type { OwnerScope } from "../owner/ownerScope.js";
import type { RunPipelineDagSnapshot, RunStore } from "../runstore/port.js";

export type PinnedRevision = { hash: string; dag: RunPipelineDagSnapshot };

/**
 * Compile the pipeline file into a revision, store it and return what a new run records.
 * Returns undefined when the pipeline file is outside the project root: such a run
 * has no catalog path to pin and keeps reloading from its files.
 */
export async function pinPipelineRevision(input: {
  store: RunStore;
  owner: OwnerScope;
  projectRoot: string;
  pipelineFile: string;
}): Promise<PinnedRevision | undefined> {
  const relative = path.relative(path.resolve(input.projectRoot), path.resolve(input.pipelineFile));
  if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) return undefined;
  let entry;
  try {
    entry = catalogPath(relative.split(path.sep).join("/"));
  } catch (error) {
    if (error instanceof CatalogSourceError) return undefined;
    throw error;
  }
  const outcome = await compilePipelineRevision(createFileCatalogSource(input.projectRoot), entry);
  if (!outcome.ok) {
    const detail = outcome.issues.map((issue) => issue.message).join("; ");
    throw new Error(`Could not compile the pipeline into a catalog revision: ${detail}`);
  }
  const { revision, sources } = outcome.value;
  await input.store.revisions.putPipelineRevision(input.owner, revision, sources);
  return { hash: revision.hash, dag: revision.compiled.dag };
}
