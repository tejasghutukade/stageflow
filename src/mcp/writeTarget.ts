import { access, realpath } from "node:fs/promises";
import path from "node:path";
import {
  isInsideProjectRoot,
  resolveWritableCatalogRoot,
  selectCatalogRootForStart,
} from "../config/catalogRelativePath.js";
import { CatalogPathError, catalogPathErrorBody } from "../config/catalogRelativePath.js";
import type { CatalogRoot } from "../config/resolveCatalogRoots.js";
import { findCatalogRoot, resolveCatalogRoots } from "../config/resolveCatalogRoots.js";
import { isConfinedOwner } from "../owner/confinement.js";
import { requestOwnerOr } from "../owner/context.js";
import { hostBaseUrl } from "../server/ensureGlobalService.js";
import type { McpToolDeps } from "./deps.js";
import { textResult } from "./toolResults.js";

export type WriteTarget = {
  /** Absolute directory the tool writes into. */
  path: string;
  /** Wire id of the project: `workspace` for the Host workspace, an absolute path for a registered project. */
  project_root: string;
};

/**
 * The project a file-writing tool targets. A named project_root resolves against the Host's catalog roots (a path
 * outside them is still honored as given). With none, the Host's workspace is used, never the Host process cwd.
 */
export async function resolveWriteTarget(deps: McpToolDeps, projectRoot: string | undefined): Promise<WriteTarget> {
  const options = { store: deps.store, bootCwd: deps.cwd };
  if (projectRoot !== undefined) {
    const found = findCatalogRoot(await resolveCatalogRoots(options), projectRoot);
    // A path outside the catalog roots is honored as given for the Host owner only.
    if (found !== undefined || isConfinedOwner()) {
      const { wireRoot } = await resolveWritableCatalogRoot(options, projectRoot);
      return { path: wireRoot.path, project_root: wireRoot.project_root };
    }
    const resolved = path.resolve(projectRoot);
    const real = await realpath(resolved).catch(() => resolved);
    return { path: real, project_root: real };
  }
  const { wireRoot } = await resolveWritableCatalogRoot(options);
  return { path: wireRoot.path, project_root: wireRoot.project_root };
}

/**
 * Where a read-only tool looks. Unlike a write target it does not require a writable or available root, so a
 * read-only registered catalog stays readable. With no project_root it uses the Host workspace when that exists,
 * else the Host's own project (the earlier default).
 */
export async function resolveReadRoot(deps: McpToolDeps, projectRoot: string | undefined): Promise<string> {
  const roots = await resolveCatalogRoots({ store: deps.store, bootCwd: deps.cwd });
  if (projectRoot !== undefined) {
    const found = findCatalogRoot(roots, projectRoot);
    if (found !== undefined) return found.path;
    if (isConfinedOwner()) return selectCatalogRootForStart(roots, projectRoot).path;
    const resolved = path.resolve(projectRoot);
    return realpath(resolved).catch(() => resolved);
  }
  const workspace = findCatalogRoot(roots, "workspace");
  if (workspace !== undefined && workspace.available !== false) return workspace.path;
  if (isConfinedOwner()) return ownReadRoot(deps);
  const resolved = path.resolve(deps.projectRoot ?? deps.cwd);
  return realpath(resolved).catch(() => resolved);
}

/**
 * The catalog a tool or card reads when nothing names one: the Host owner's is `deps.projectRoot`, another owner's
 * is its own default root, else the root a run would start from. Never the Host owner's project for another owner.
 */
export async function implicitReadRoot(deps: McpToolDeps): Promise<string> {
  if (!isConfinedOwner()) return deps.projectRoot ?? deps.cwd;
  const named = await deps.ownerRoots?.namedDefaultFor(requestOwnerOr(deps.ownerRoots.hostOwner));
  if (named !== undefined) return ownReadRoot(deps);
  return selectCatalogRootForStart(await resolveCatalogRoots({ store: deps.store, bootCwd: deps.cwd })).path;
}

/** Another owner's first own root: the registered one, or the default the Host names. */
async function ownReadRoot(deps: McpToolDeps): Promise<string> {
  const roots = await resolveCatalogRoots({ store: deps.store, bootCwd: deps.cwd });
  const own = roots.find((root) => root.kind === "registered" && !root.read_only);
  return own?.path ?? selectCatalogRootForStart(roots).path;
}

/**
 * With no project_root, a tool that names catalog files keeps the earlier default (the sole registered project)
 * when every named file is there, and otherwise uses the Host workspace when every named file is inside it and
 * present. Undefined means keep that default.
 */
export async function workspaceWireRootDefault(
  deps: McpToolDeps,
  projectRoot: string | undefined,
  relativePaths: ReadonlyArray<string | undefined>,
): Promise<string | undefined> {
  if (projectRoot !== undefined) return projectRoot;
  const named = relativePaths.filter((p): p is string => typeof p === "string" && p.trim() !== "" && !path.isAbsolute(p));
  if (named.length === 0) return undefined;
  const roots = await resolveCatalogRoots({ store: deps.store, bootCwd: deps.cwd });
  const workspace = findCatalogRoot(roots, "workspace");
  if (workspace === undefined || workspace.available === false) return undefined;
  let previous: CatalogRoot | undefined;
  try {
    previous = selectCatalogRootForStart(roots);
  } catch (error) {
    if (!(error instanceof CatalogPathError)) throw error;
  }
  if (previous !== undefined && (await allPresentUnder(previous.path, named))) return undefined;
  return (await allPresentUnder(workspace.path, named)) ? workspace.project_root : undefined;
}

async function allPresentUnder(root: string, relativePaths: ReadonlyArray<string>): Promise<boolean> {
  const resolved = relativePaths.map((rel) => path.resolve(root, rel.trim()));
  if (!resolved.every((abs) => isInsideProjectRoot(root, abs))) return false;
  for (const abs of resolved) {
    if (!(await access(abs).then(() => true, () => false))) return false;
  }
  return true;
}

export function projectFields(target: WriteTarget): { project_root: string; project_path: string } {
  return { project_root: target.project_root, project_path: target.path };
}

/** Run a handler, answering a catalog root failure (unknown, read-only, workspace unavailable) as a tool error. */
export async function catching<T>(work: () => Promise<T>): Promise<T | ReturnType<typeof textResult>> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof CatalogPathError) return textResult(catalogPathErrorBody(error), true);
    throw error;
  }
}

/** Console base for this MCP session: the address the client reached the Host on, else the local Host. */
export function consoleBase(deps: McpToolDeps): string {
  return (deps.mcpToolsetSession?.baseUrl ?? hostBaseUrl()).replace(/\/+$/, "");
}

export function consoleUrl(deps: McpToolDeps, hashPath: string): string {
  return `${consoleBase(deps)}/#${hashPath}`;
}

export function runConsoleUrl(deps: McpToolDeps, runId: string): string {
  return consoleUrl(deps, `/runs/${encodeURIComponent(runId)}`);
}

export function pipelineConsoleUrl(deps: McpToolDeps, pipelineId: string, projectRoot: string): string {
  const query = projectRoot === "workspace" ? "" : `?${new URLSearchParams({ project_root: projectRoot })}`;
  return consoleUrl(deps, `/pipelines/${encodeURIComponent(pipelineId)}${query}`);
}

/** Name an absolute project directory the way the console and `project_root` arguments do. */
export async function targetForPath(deps: McpToolDeps, absPath: string): Promise<WriteTarget> {
  const roots = await resolveCatalogRoots({ store: deps.store, bootCwd: deps.cwd });
  const found = findCatalogRoot(roots, absPath);
  return found !== undefined
    ? { path: found.path, project_root: found.project_root }
    : { path: absPath, project_root: absPath };
}

export function withProject<T>(result: T, target: WriteTarget, extra: Record<string, unknown> = {}): T {
  if (typeof result !== "object" || result === null || Array.isArray(result)) return result;
  return { ...result, ...projectFields(target), ...extra };
}
