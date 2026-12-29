import { Effect } from "effect";
import { PACKAGE_VERSION } from "../package-meta.js";
import { canonicalJson, sha256Hex } from "../util/canonicalJson.js";
import { catalogPath, type CatalogPath, type CatalogSource } from "../config/catalogSource.js";
import { runEffect } from "../effect/runEffect.js";
import {
  loadPipelineFromObjectOutcome,
  loadPipelineFromSourceOutcomeEffect,
  type LoadedPipeline,
  type LoadOutcome,
} from "../config/loadPipeline.js";
import type { InlinePipelineDefinition } from "../types/pipeline.js";
import { loadSuccess } from "../config/loadOutcome.js";
import { buildPipelineDagSnapshotFromLoaded } from "../runstore/pipelineDagSnapshot.js";
import type { RunPipelineDagSnapshot } from "../runstore/port.js";
import { createRecordingCatalogSource } from "./recordingSource.js";

export const REVISION_FORMAT_VERSION = 1 as const;

/** Catalog path used as the revision entry for an inline pipeline body. Not a project file. */
export const INLINE_REVISION_ENTRY: CatalogPath = catalogPath("_inline.pipeline.yaml");

export type RevisionSourceFile = { path: CatalogPath; sha256: string };

/** What the hash covers. Nothing else. */
export type PipelineRevisionKey = {
  revision_format: typeof REVISION_FORMAT_VERSION;
  kind: "pipeline";
  pipeline_id: string;
  entry: CatalogPath;
  files: RevisionSourceFile[];
};

export type PipelineRevision = {
  key: PipelineRevisionKey;
  hash: string;
  compiled_by: string;
  compiled: {
    loaded: LoadedPipeline;
    dag: RunPipelineDagSnapshot;
  };
};

/** The exact text of every file in key.files. */
export type RevisionSources = Record<CatalogPath, string>;

export function pipelineRevisionHash(key: PipelineRevisionKey): string {
  return `sha256:${sha256Hex(canonicalJson(key))}`;
}

export function compilePipelineRevisionEffect(
  source: CatalogSource,
  entry: CatalogPath,
  options: { requireIo?: boolean } = {},
): Effect.Effect<LoadOutcome<{ revision: PipelineRevision; sources: RevisionSources }>> {
  return Effect.gen(function* () {
    const recording = createRecordingCatalogSource(source);
    const outcome = yield* loadPipelineFromSourceOutcomeEffect(recording, entry, {
      ...(options.requireIo !== undefined ? { requireIo: options.requireIo } : {}),
    });
    if (!outcome.ok) return outcome;

    const loaded: LoadedPipeline = { ...outcome.value, pipelinePath: entry };

    const reads = recording.recorded();
    const key: PipelineRevisionKey = {
      revision_format: REVISION_FORMAT_VERSION,
      kind: "pipeline",
      pipeline_id: loaded.pipeline.id,
      entry,
      files: reads.map((r) => ({ path: r.path, sha256: r.sha256 })),
    };
    const sources: RevisionSources = {};
    for (const r of reads) sources[r.path] = r.text;

    const revision: PipelineRevision = {
      key,
      hash: pipelineRevisionHash(key),
      compiled_by: PACKAGE_VERSION,
      compiled: { loaded, dag: buildPipelineDagSnapshotFromLoaded(loaded) },
    };
    return loadSuccess({ revision, sources }, outcome.issues);
  });
}

export async function compilePipelineRevision(
  source: CatalogSource,
  entry: CatalogPath,
  options: { requireIo?: boolean } = {},
): Promise<LoadOutcome<{ revision: PipelineRevision; sources: RevisionSources }>> {
  return runEffect(compilePipelineRevisionEffect(source, entry, options));
}

export function inlinePipelineRevisionText(body: InlinePipelineDefinition): string {
  return canonicalJson(body);
}

export async function compileInlinePipelineRevision(
  source: CatalogSource,
  body: InlinePipelineDefinition,
  options: { requireIo?: boolean } = {},
): Promise<LoadOutcome<{ revision: PipelineRevision; sources: RevisionSources }>> {
  const recording = createRecordingCatalogSource(source);
  const outcome = await loadPipelineFromObjectOutcome(body, {
    source: recording,
    ...(options.requireIo !== undefined ? { requireIo: options.requireIo } : {}),
  });
  if (!outcome.ok) return outcome;

  const loaded: LoadedPipeline = { ...outcome.value, pipelinePath: INLINE_REVISION_ENTRY };
  const bodyText = inlinePipelineRevisionText(body);
  const reads = recording.recorded();
  const files = [
    { path: INLINE_REVISION_ENTRY, sha256: sha256Hex(bodyText) },
    ...reads.map((r) => ({ path: r.path, sha256: r.sha256 })),
  ].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const key: PipelineRevisionKey = {
    revision_format: REVISION_FORMAT_VERSION,
    kind: "pipeline",
    pipeline_id: loaded.pipeline.id,
    entry: INLINE_REVISION_ENTRY,
    files,
  };
  const sources: RevisionSources = { [INLINE_REVISION_ENTRY]: bodyText };
  for (const r of reads) sources[r.path] = r.text;

  const revision: PipelineRevision = {
    key,
    hash: pipelineRevisionHash(key),
    compiled_by: PACKAGE_VERSION,
    compiled: { loaded, dag: buildPipelineDagSnapshotFromLoaded(loaded) },
  };
  return loadSuccess({ revision, sources }, outcome.issues);
}
