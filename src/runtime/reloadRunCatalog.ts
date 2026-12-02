import { access } from "node:fs/promises";
import { loadPipeline, loadPipelineFromObject } from "../config/loadPipeline.js";
import { normalizeCatalogPath } from "../runstore/normalizeCatalogPath.js";
import type { RunMeta } from "../runstore/port.js";
import type { LoadedPipeline } from "../types/pipeline.js";

function missingLocator(field: string, runId: string): never {
  throw new Error(
    `Run ${runId} is missing ${field}; reload requires stored catalog locators.`,
  );
}

function requireProjectRoot(meta: RunMeta): string {
  if (!meta.project_root) {
    missingLocator("project_root", meta.run_id);
  }
  return normalizeCatalogPath(meta.project_root);
}

function requirePipelinePath(meta: RunMeta): string {
  if (!meta.pipeline_path) {
    missingLocator("pipeline_path", meta.run_id);
  }
  return normalizeCatalogPath(meta.pipeline_path);
}

async function assertCatalogFileExists(
  filePath: string,
  label: string,
): Promise<void> {
  try {
    await access(filePath);
  } catch {
    throw new Error(`${label} not found at stored path: ${filePath}`);
  }
}

export async function reloadPipelineForRun(
  meta: RunMeta,
): Promise<LoadedPipeline> {
  // An inline-pipeline run (no pipeline_path — nothing was ever written to a
  // catalog file) carries its own pipeline body in meta.inline_pipeline
  // instead, the same way a task without task_path reloads from task_yaml.
  // Prefer this before requiring path locators; project_root is optional and
  // falls back to cwd (same as loadPipelineFromObject).
  if (meta.inline_pipeline) {
    const projectRoot = meta.project_root
      ? normalizeCatalogPath(meta.project_root)
      : process.cwd();
    return loadPipelineFromObject(meta.inline_pipeline, { projectRoot });
  }
  const projectRoot = requireProjectRoot(meta);
  const pipelinePath = requirePipelinePath(meta);
  await assertCatalogFileExists(pipelinePath, "Pipeline");
  return loadPipeline(pipelinePath, { cwd: projectRoot });
}
