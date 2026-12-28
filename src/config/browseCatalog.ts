import path from "node:path";
import type { StageGateKind } from "../types/stage.js";
import type { LoadedManifest } from "../types/stageflowManifest.js";
import type { PipelineStageSource } from "../types/pipeline.js";
import type { LoadIssue } from "./loadOutcome.js";
import { loadPipeline } from "./loadPipeline.js";
import { loadTask } from "./loadTask.js";
import type { CatalogContext } from "./resolveCatalogContext.js";
import {
  resolveStageflowContext,
  type CatalogManifestStatus,
  type StageflowContext,
} from "../project/resolveStageflowContext.js";
import { scanCatalogPaths, type CatalogPathKind } from "./scanCatalogPaths.js";
import type { ValidationFinding } from "./validateCatalog.js";

export type TaskListing = {
  path: string;
  id: string;
  goal: string;
};

export type PipelineStageListing = {
  id: string;
  gate_kinds?: StageGateKind[];
  uses_path?: string;
  inline?: boolean;
  model?: string;
  skill?: string;
};

export type PipelineListing = {
  path: string;
  id: string;
  stages: PipelineStageListing[];
};

export type CatalogBrowseWarning = {
  path: string;
  kind: "pipeline" | "task";
  error: string;
};

export type CatalogBrowseResult = {
  projectRoot: string | null;
  manifest: LoadedManifest | null;
  manifestStatus: CatalogManifestStatus;
  issues: LoadIssue[];
  pipelines: PipelineListing[];
  tasks: TaskListing[];
  models: string[];
  warnings: CatalogBrowseWarning[];
};

export type CatalogScanPaths = {
  pipelinePaths: string[];
  taskPaths: string[];
  triggerPaths: string[];
  evalPaths: string[];
  datasetPaths: string[];
};

function repoRelPath(projectRoot: string, absPath: string): string {
  return path.relative(projectRoot, absPath).replace(/\\/g, "/");
}

function mapStageListing(
  stage: { id: string; gate_kinds?: StageGateKind[]; model?: string; skill?: string },
  source: PipelineStageSource | undefined,
  projectRoot: string,
): PipelineStageListing {
  const listing: PipelineStageListing = {
    id: stage.id,
    ...(stage.gate_kinds !== undefined ? { gate_kinds: stage.gate_kinds } : {}),
  };
  if (source?.kind === "inline") {
    listing.inline = true;
  } else if (source?.kind === "file") {
    listing.uses_path = repoRelPath(projectRoot, source.path);
  }
  if (typeof stage.model === "string" && stage.model.trim() !== "") {
    listing.model = stage.model;
  }
  if (typeof stage.skill === "string" && stage.skill.trim() !== "") {
    listing.skill = stage.skill;
  }
  return listing;
}

function catalogReadyFromStageflow(
  ctx: StageflowContext,
): ctx is StageflowContext & { manifest: LoadedManifest } {
  return ctx.manifestStatus === "ok" && ctx.manifest !== null;
}

function catalogReady(ctx: CatalogContext): ctx is CatalogContext & {
  projectRoot: string;
  manifest: LoadedManifest;
} {
  return ctx.manifestStatus === "ok" && ctx.projectRoot !== null && ctx.manifest !== null;
}

function repoRelForWarning(projectRoot: string, absFilePath: string): string {
  return path.relative(projectRoot, absFilePath).replace(/\\/g, "/").replace(/^\.\/+/, "");
}

export async function catalogScanListingWarning(
  manifest: LoadedManifest,
  kind: CatalogPathKind,
  absFilePath: string,
): Promise<ValidationFinding | undefined> {
  const scanned = await scanCatalogPaths(manifest, kind);
  const target = path.resolve(absFilePath);
  if (scanned.some((entry) => path.resolve(entry) === target)) {
    return undefined;
  }
  const rel = repoRelForWarning(manifest.projectRoot, absFilePath);
  if (kind === "trigger") {
    return {
      severity: "warning",
      code: "trigger.outside_trigger_root",
      path: rel,
      message: `${rel} is not discovered by the catalog scan (missing triggers root, catalog.exclude, or filename pattern), so it will not be listed or fired.`,
      category: "catalog",
    };
  }
  if (kind === "eval") {
    return {
      severity: "warning",
      code: "eval.outside_eval_root",
      path: rel,
      message: `${rel} is not discovered by the catalog scan (missing evals root, catalog.exclude, or filename pattern), so it will not be listed.`,
      category: "catalog",
    };
  }
  return {
    severity: "warning",
    code: "dataset.outside_dataset_root",
    path: rel,
    message: `${rel} is not discovered by the catalog scan (missing datasets root, catalog.exclude, or filename pattern), so it will not be listed.`,
    category: "catalog",
  };
}

export async function getCatalogScanPaths(
  ctx: CatalogContext,
): Promise<CatalogScanPaths | null> {
  if (!catalogReady(ctx)) {
    return null;
  }
  const [pipelinePaths, taskPaths, triggerPaths, evalPaths, datasetPaths] = await Promise.all([
    scanCatalogPaths(ctx.manifest, "pipeline"),
    scanCatalogPaths(ctx.manifest, "task"),
    scanCatalogPaths(ctx.manifest, "trigger"),
    scanCatalogPaths(ctx.manifest, "eval"),
    scanCatalogPaths(ctx.manifest, "dataset"),
  ]);
  return { pipelinePaths, taskPaths, triggerPaths, evalPaths, datasetPaths };
}

async function listTasksFromManifest(
  projectRoot: string,
  manifest: LoadedManifest,
  warnings: CatalogBrowseWarning[],
): Promise<TaskListing[]> {
  const filePaths = await scanCatalogPaths(manifest, "task");
  const listings: TaskListing[] = [];

  for (const filePath of filePaths) {
    try {
      const task = await loadTask(filePath);
      listings.push({
        path: repoRelPath(projectRoot, filePath),
        id: task.id,
        goal: task.goal,
      });
    } catch (err) {
      warnings.push({
        path: repoRelPath(projectRoot, filePath),
        kind: "task",
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  listings.sort((a, b) => {
    const pathCmp = a.path.localeCompare(b.path);
    if (pathCmp !== 0) return pathCmp;
    return a.id.localeCompare(b.id);
  });
  return listings;
}

async function listPipelinesFromManifest(
  projectRoot: string,
  manifest: LoadedManifest,
  warnings: CatalogBrowseWarning[],
): Promise<PipelineListing[]> {
  const filePaths = await scanCatalogPaths(manifest, "pipeline");
  const listings: PipelineListing[] = [];

  for (const filePath of filePaths) {
    try {
      const loaded = await loadPipeline(filePath, { cwd: projectRoot });
      listings.push({
        path: repoRelPath(projectRoot, filePath),
        id: loaded.pipeline.id,
        stages: loaded.stages.map((stage) =>
          mapStageListing(stage, loaded.stageSources?.[stage.id], projectRoot),
        ),
      });
    } catch (err) {
      warnings.push({
        path: repoRelPath(projectRoot, filePath),
        kind: "pipeline",
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  listings.sort((a, b) => {
    const pathCmp = a.path.localeCompare(b.path);
    if (pathCmp !== 0) return pathCmp;
    return a.id.localeCompare(b.id);
  });
  return listings;
}

/** Model ids the project's pipelines already use. The provider catalog (src/models) owns the choosable list. */
async function listModelsFromManifest(
  projectRoot: string,
  manifest: LoadedManifest,
): Promise<string[]> {
  const models = new Set<string>();
  const filePaths = await scanCatalogPaths(manifest, "pipeline");
  for (const filePath of filePaths) {
    try {
      const loaded = await loadPipeline(filePath, { cwd: projectRoot });
      for (const stage of loaded.stages) {
        if (stage.model?.trim()) {
          models.add(stage.model);
        }
      }
    } catch {
      // skip invalid pipelines
    }
  }
  return [...models].sort((a, b) => a.localeCompare(b));
}

export async function browseCatalog(
  invocationCwd: string | StageflowContext,
): Promise<CatalogBrowseResult> {
  const ctx =
    typeof invocationCwd === "string"
      ? await resolveStageflowContext(invocationCwd)
      : invocationCwd;
  const base = {
    projectRoot: ctx.manifestStatus === "not_git" ? null : ctx.projectRoot,
    manifest: ctx.manifest,
    manifestStatus: ctx.manifestStatus,
    issues: ctx.manifestIssues,
  };

  if (!catalogReadyFromStageflow(ctx)) {
    return {
      ...base,
      pipelines: [],
      tasks: [],
      models: [],
      warnings: [],
    };
  }

  const warnings: CatalogBrowseWarning[] = [];
  const [pipelines, tasks, models] = await Promise.all([
    listPipelinesFromManifest(ctx.projectRoot, ctx.manifest, warnings),
    listTasksFromManifest(ctx.projectRoot, ctx.manifest, warnings),
    listModelsFromManifest(ctx.projectRoot, ctx.manifest),
  ]);

  return {
    ...base,
    pipelines,
    tasks,
    models,
    warnings,
  };
}

export async function listPipelinesForContext(
  ctx: CatalogContext,
): Promise<PipelineListing[]> {
  if (!catalogReady(ctx)) {
    return [];
  }
  return listPipelinesFromManifest(ctx.projectRoot, ctx.manifest, []);
}

export async function listTasksForContext(ctx: CatalogContext): Promise<TaskListing[]> {
  if (!catalogReady(ctx)) {
    return [];
  }
  return listTasksFromManifest(ctx.projectRoot, ctx.manifest, []);
}

export async function listModelsForContext(ctx: CatalogContext): Promise<string[]> {
  if (!catalogReady(ctx)) {
    return [];
  }
  return listModelsFromManifest(ctx.projectRoot, ctx.manifest);
}
