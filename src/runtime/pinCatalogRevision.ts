import path from "node:path";
import { Effect } from "effect";
import { compileInlinePipelineRevision, compilePipelineRevision } from "../catalog/revision.js";
import type { InlinePipelineDefinition } from "../types/pipeline.js";
import { LATEST_CHANNEL } from "../catalog/revisionStore.js";
import { catalogPath, CatalogSourceError, type CatalogPath } from "../config/catalogSource.js";
import { createFileCatalogSource } from "../config/fileCatalogSource.js";
import { runEffect } from "../effect/runEffect.js";
import type { OwnerScope } from "../owner/ownerScope.js";
import { normalizeProjectRoot } from "../runstore/normalizeCatalogPath.js";
import { sha256Hex } from "../util/canonicalJson.js";
import type { LoadedPipeline } from "../config/loadPipeline.js";
import type { RunPipelineDagSnapshot, RunStore } from "../runstore/port.js";

export type PinnedRevision = { hash: string; dag: RunPipelineDagSnapshot };

/** A run's stored revision: the hash it records and the compiled pipeline it runs. */
export type StoredPipelineRevision = PinnedRevision & { loaded: LoadedPipeline };

/** Which stored pipeline revision a run starts from: a hash, or a channel resolved once at start. */
export type RevisionRef = { hash: string } | { channel: string };

/** The catalog path of a pipeline file inside the project root, or undefined when it is outside. */
export function pipelineCatalogEntry(projectRoot: string, pipelineFile: string): CatalogPath | undefined {
  let relative = relativeInside(path.resolve(projectRoot), path.resolve(pipelineFile));
  // One side may be a symlinked spelling of the other (macOS /var and /private/var).
  relative ??= relativeInside(normalizeProjectRoot(projectRoot), normalizeProjectRoot(pipelineFile));
  if (relative === undefined) return undefined;
  try {
    return catalogPath(relative.split(path.sep).join("/"));
  } catch (error) {
    if (error instanceof CatalogSourceError) return undefined;
    throw error;
  }
}

function relativeInside(root: string, file: string): string | undefined {
  const relative = path.relative(root, file);
  if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) return undefined;
  return relative;
}

/** The key that scopes a project's pipeline channels: the same folder gives the same key however it is spelled. */
export function pipelineProjectKey(projectRoot: string): string {
  return sha256Hex(normalizeProjectRoot(projectRoot)).slice(0, 16);
}

/** True when the reference names nothing but the default: follow the files. */
export function followsLatest(ref: RevisionRef | undefined): boolean {
  return ref === undefined || ("channel" in ref && ref.channel === LATEST_CHANNEL);
}

export type ResolvedRevision =
  | { ok: true; revision: StoredPipelineRevision }
  | { ok: false; code: "revision.not_found"; reason: string };

/**
 * Look up the stored revision a run should start from. A channel resolves to the hash it
 * points at now. Never reads or compiles the pipeline files.
 */
export async function resolvePipelineRevision(input: {
  store: RunStore;
  owner: OwnerScope;
  projectRoot: string;
  pipelineFile: string;
  ref: RevisionRef;
}): Promise<ResolvedRevision> {
  const entry = pipelineCatalogEntry(input.projectRoot, input.pipelineFile);
  const display = entry ?? input.pipelineFile;
  if (entry === undefined) {
    return {
      ok: false,
      code: "revision.not_found",
      reason: `Pipeline ${display} is outside the project root and has no stored revisions`,
    };
  }
  let hash: string;
  if ("channel" in input.ref) {
    const channel = await input.store.revisions.getChannel(
      input.owner,
      { kind: "pipeline", projectKey: pipelineProjectKey(input.projectRoot), entry },
      input.ref.channel,
    );
    if (!channel) {
      return {
        ok: false,
        code: "revision.not_found",
        reason: `Channel "${input.ref.channel}" is not published for pipeline ${entry}`,
      };
    }
    hash = String(channel.revision);
  } else {
    hash = input.ref.hash;
  }
  const found = await input.store.revisions.getPipelineRevision(input.owner, hash);
  if (!found || found.revision.key.entry !== entry) {
    return {
      ok: false,
      code: "revision.not_found",
      reason: `Revision ${hash} is not stored for pipeline ${entry}`,
    };
  }
  return {
    ok: true,
    revision: { hash, dag: found.revision.compiled.dag, loaded: found.revision.compiled.loaded },
  };
}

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
  const entry = pipelineCatalogEntry(input.projectRoot, input.pipelineFile);
  if (entry === undefined) return undefined;
  const outcome = await runEffect(
    Effect.tryPromise({
      try: () => compilePipelineRevision(createFileCatalogSource(input.projectRoot), entry),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    }),
  );
  if (!outcome.ok) {
    const detail = outcome.issues.map((issue) => issue.message).join("; ");
    throw new Error(`Could not compile the pipeline into a catalog revision: ${detail}`);
  }
  const { revision, sources } = outcome.value;
  await runEffect(
    Effect.tryPromise({
      try: () => input.store.revisions.putPipelineRevision(input.owner, revision, sources),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    }),
  );
  return { hash: revision.hash, dag: revision.compiled.dag };
}

/** Compile an inline pipeline body into a revision, store it and return what a new run records. */
export async function pinInlinePipelineRevision(input: {
  store: RunStore;
  owner: OwnerScope;
  projectRoot: string;
  pipeline: InlinePipelineDefinition;
}): Promise<PinnedRevision> {
  const outcome = await runEffect(
    Effect.tryPromise({
      try: () => compileInlinePipelineRevision(createFileCatalogSource(input.projectRoot), input.pipeline),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    }),
  );
  if (!outcome.ok) {
    const detail = outcome.issues.map((issue) => issue.message).join("; ");
    throw new Error(`Could not compile the pipeline into a catalog revision: ${detail}`);
  }
  const { revision, sources } = outcome.value;
  await runEffect(
    Effect.tryPromise({
      try: () => input.store.revisions.putPipelineRevision(input.owner, revision, sources),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    }),
  );
  return { hash: revision.hash, dag: revision.compiled.dag };
}