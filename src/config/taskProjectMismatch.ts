import { readFile } from "node:fs/promises";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { isInsideProjectRoot } from "../agents/projectRoot.js";
import { WORKSPACE_CATALOG_ID } from "../project/workspaceCatalog.js";
import { coerceTaskFile } from "./loadTask.js";
import type { CatalogRoot } from "./resolveCatalogRoots.js";

export const TASK_PROJECT_MISMATCH = "task_project_mismatch";

/** Folder name, "Workspace" for the workspace; two folders of one name keep their parent folder. */
function projectName(root: CatalogRoot, roots: readonly CatalogRoot[]): string {
  if (root.kind === "workspace") return "Workspace";
  if (root.kind === "seeded") return root.project_root;
  const name = path.basename(root.path);
  const shared = roots.some(
    (other) => other !== root && other.project_root !== WORKSPACE_CATALOG_ID && path.basename(other.path) === name,
  );
  return shared ? `${path.basename(path.dirname(root.path))}/${name}` : name;
}

async function readYamlInRoot(rootPath: string, filePath: string): Promise<unknown> {
  if (!isInsideProjectRoot(rootPath, filePath)) return undefined;
  try {
    return parseYaml(await readFile(filePath, "utf8"));
  } catch {
    return undefined;
  }
}

function listed(names: string[]): string {
  return names.length < 2 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

/**
 * Why a task missing from the pipeline's project cannot start, when another project has it.
 * `roots` must be the caller's own catalog roots: no other project is read or named.
 */
export async function explainTaskProjectMismatch(input: {
  roots: readonly CatalogRoot[];
  pipelineRoot: CatalogRoot;
  /** Task path as the caller sent it, relative to a project. */
  taskPath: string;
  /** Absolute path of the pipeline file in `pipelineRoot`. */
  pipelinePath: string;
}): Promise<string | undefined> {
  const { roots, pipelineRoot, taskPath, pipelinePath } = input;
  const pipeline = await readYamlInRoot(pipelineRoot.path, pipelinePath);
  if (pipeline === undefined) return undefined;

  const holders: Array<{ root: CatalogRoot; taskId: string }> = [];
  for (const root of roots) {
    if (root.path === pipelineRoot.path) continue;
    const task = coerceTaskFile(await readYamlInRoot(root.path, path.resolve(root.path, taskPath)));
    if (task) holders.push({ root, taskId: task.id });
  }
  if (holders.length === 0) return undefined;

  const declared = (pipeline as { id?: unknown } | null)?.id;
  const pipelineId = typeof declared === "string" ? declared : path.basename(pipelinePath);
  const target = projectName(pipelineRoot, roots);
  const projects = [...holders.map((h) => projectName(h.root, roots)), target];
  return `Task "${holders[0]!.taskId}" can't run with pipeline "${pipelineId}": they belong to different projects (${listed(projects)}). Pick a task from ${target}.`;
}
