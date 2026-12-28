import { accessSync } from "node:fs";
import path from "node:path";
import { GUIDE_PIPELINES_ROOT } from "../config/ensureCatalogScanRoot.js";
import { STAGE_ID_PATTERN } from "../config/createStage.js";
import { ensureWorkspaceCatalog, workspaceCatalogPath, type WorkspaceCatalogState } from "../project/workspaceCatalog.js";
import { placementDeniedByMode } from "../toolkit/modePolicy.js";
import { resolveMode } from "../toolkit/modes.js";

/** Where the Guide saves. A project with stageflow.yaml keeps its own catalog. Otherwise the workspace catalog, which Pipelines and Catalog list. */
export function guideWriteRoot(hostProjectRoot: string, workspace?: WorkspaceCatalogState): string {
  try {
    accessSync(path.join(hostProjectRoot, "stageflow.yaml"));
    return hostProjectRoot;
  } catch {
    if (workspace) workspace.ensure();
    else ensureWorkspaceCatalog();
    return workspaceCatalogPath();
  }
}

/** One folder per pipeline. Stage files are written beside the pipeline file. */
export function guidePipelineDirectory(id: string): string {
  return `${GUIDE_PIPELINES_ROOT}/${id}`;
}

export function guidePipelineFile(id: string): string {
  return `${guidePipelineDirectory(id)}/${id}.pipeline.yaml`;
}

const PACKAGE_PATH_TOOLS = new Set([
  "write_stage",
  "write_pipeline",
  "write_task",
  "read_pipeline",
]);

function pipelineIdFromFile(relPath: string): string | undefined {
  const base = relPath.replace(/\\/g, "/").split("/").pop() ?? "";
  if (!base.endsWith(".pipeline.yaml")) return undefined;
  const id = base.slice(0, -".pipeline.yaml".length);
  return STAGE_ID_PATTERN.test(id) ? id : undefined;
}

function escapesProject(relPath: string): boolean {
  const norm = relPath.replace(/\\/g, "/");
  return path.isAbsolute(relPath) || norm.startsWith("/") || norm.split("/").includes("..");
}

function guideWriteCatalogId(args: Record<string, unknown>): string {
  const top = typeof args.id === "string" ? args.id.trim() : "";
  if (top) return top;
  const pipeline = args.pipeline;
  if (pipeline && typeof pipeline === "object" && !Array.isArray(pipeline)) {
    const pipelineId = (pipeline as Record<string, unknown>).id;
    if (typeof pipelineId === "string") return pipelineId.trim();
  }
  return "";
}

/**
 * Pipeline and stage files always land in pipelines/<id>/.
 * A path that already exists under the catalog is left alone so an edit keeps that package.
 * Any other path, including one the person named, is rewritten.
 */
export function placeGuideWriteArgs(
  name: string,
  args: Record<string, unknown>,
  fileExists: (relPath: string) => boolean = () => false,
): { ok: true; args: Record<string, unknown> } | { ok: false; message: string } {
  const next: Record<string, unknown> = { ...args };
  delete next.project_root;

  const id = guideWriteCatalogId(next);
  if (STAGE_ID_PATTERN.test(id) && name === "write_pipeline" && next.mode === "create") {
    next.directory = guidePipelineDirectory(id);
  }

  const refusal = placementDeniedByMode(name, next);
  if (refusal) return { ok: false, message: refusal };

  const resolved = resolveMode(name, next);
  const writeMode = resolved?.ok ? resolved.resolved.mode : undefined;
  if (STAGE_ID_PATTERN.test(id)) {
    if (name === "write_stage" && writeMode === "standalone_create") {
      next.pipeline_directory = guidePipelineDirectory(id);
    }
  }

  if (!PACKAGE_PATH_TOOLS.has(name) || typeof next.path !== "string") return { ok: true, args: next };
  const given = next.path.trim();
  const pipelineId = pipelineIdFromFile(given);
  if (!pipelineId) return { ok: true, args: next };
  const canonical = guidePipelineFile(pipelineId);
  if (given.replace(/\\/g, "/") === canonical) return { ok: true, args: next };
  if (escapesProject(given) || !fileExists(given)) next.path = canonical;
  return { ok: true, args: next };
}
