import path from "node:path";
import type { CatalogRoot, ResolveCatalogRootsOptions } from "./resolveCatalogRoots.js";
import { findCatalogRoot, resolveCatalogRoots } from "./resolveCatalogRoots.js";
import { defineErrorTag } from "../effect/errorTag.js";
import { isOwnerRootError, type OwnerRoots } from "../agents/ownerRoots.js";
import { getRequestOwner } from "../owner/context.js";
import type { OwnerScope } from "../owner/ownerScope.js";
import { ensureCatalogManifest, WORKSPACE_CATALOG_ID } from "../project/workspaceCatalog.js";
import { catalogPolicy } from "./catalogPolicy.js";
import { isInsideProjectRoot, realProjectRoot } from "../agents/projectRoot.js";

export type CatalogPathErrorCode =
  | "absolute_path_not_allowed"
  | "path_outside_project_root"
  | "unknown_project_root"
  | "catalog_root_read_only"
  | "project_root_required"
  | "project_root_not_owned";

export class CatalogPathError extends Error {
  declare readonly _tag: "CatalogPathError";
  readonly code: CatalogPathErrorCode;
  readonly registered_roots: string[];

  constructor(
    message: string,
    code: CatalogPathErrorCode,
    registered_roots: string[],
  ) {
    super(message);
    this.name = "CatalogPathError";
    this.code = code;
    this.registered_roots = registered_roots;
  }
}

defineErrorTag(CatalogPathError, "CatalogPathError");

export { isInsideProjectRoot };

export type ResolveCatalogRelativePathInput = {
  /** Caller-supplied path (pipeline, task, etc.). */
  inputPath: string;
  /** Optional wire project_root (symbolic seeded id or absolute). */
  projectRoot?: string;
  roots: CatalogRoot[];
  fieldName?: string;
};

export type ResolvedCatalogPath = {
  absolutePath: string;
  root: CatalogRoot;
  relativePath: string;
};

/**
 * Network-surface path contract: refuse absolute paths; resolve relative under
 * a selected catalog root; refuse `..` escape via realpath containment.
 */
export function resolveCatalogRelativePath(
  input: ResolveCatalogRelativePathInput,
): ResolvedCatalogPath {
  const field = input.fieldName ?? "path";
  const registered = input.roots.map((r) => r.project_root);

  if (path.isAbsolute(input.inputPath)) {
    const rootsList =
      registered.length > 0
        ? registered.join(", ")
        : "(none — register a project or use the workspace catalog)";
    throw new CatalogPathError(
      `Absolute ${field} is not allowed on network surfaces. Use a catalog-relative path under project_root (registered or seeded roots: ${rootsList}). Local CLI may pass absolute paths and auto-registers the project folder.`,
      "absolute_path_not_allowed",
      registered,
    );
  }

  const root = selectCatalogRootForStart(input.roots, input.projectRoot);

  const absolutePath = path.resolve(root.path, input.inputPath);
  if (!isInsideProjectRoot(root.path, absolutePath)) {
    throw new CatalogPathError(
      `${field} escapes project_root ${root.project_root}`,
      "path_outside_project_root",
      registered,
    );
  }

  return {
    absolutePath,
    root,
    relativePath: path.relative(root.path, absolutePath).replace(/\\/g, "/"),
  };
}

export function catalogPathErrorBody(err: CatalogPathError): {
  error: string;
  code: CatalogPathErrorCode;
  registered_roots: string[];
  hint?: string;
} {
  const body: {
    error: string;
    code: CatalogPathErrorCode;
    registered_roots: string[];
    hint?: string;
  } = {
    error: err.message,
    code: err.code,
    registered_roots: err.registered_roots,
  };
  if (err.code === "absolute_path_not_allowed") {
    body.hint =
      "MCP/HTTP: relative path under project_root; CLI may pass absolute paths and auto-register.";
  }
  return body;
}

/**
 * Pick the catalog root for start_run / POST /api/runs.
 * Wire project_root (symbolic seeded id or absolute) maps to CatalogRoot.path
 * (absolute store key). When omitted: sole root, or sole non-seeded root;
 * otherwise require explicit — no invent.
 */
export function selectCatalogRootForStart(
  roots: CatalogRoot[],
  projectRoot?: string,
): CatalogRoot {
  const registered = roots.map((r) => r.project_root);
  if (projectRoot !== undefined) {
    const found = findCatalogRoot(roots, projectRoot);
    if (found === undefined) {
      throw new CatalogPathError(
        `Unknown project_root: ${projectRoot}`,
        "unknown_project_root",
        registered,
      );
    }
    return found;
  }
  if (roots.length === 0) {
    throw new CatalogPathError(
      "No catalog roots configured; ensure a project_root first",
      "unknown_project_root",
      registered,
    );
  }
  if (roots.length === 1) {
    return roots[0]!;
  }
  const registeredOnly = roots.filter((r) => r.kind === "registered");
  if (registeredOnly.length === 1) {
    return registeredOnly[0]!;
  }
  const nonSeeded = roots.filter((r) => r.kind !== "seeded");
  if (nonSeeded.length === 1) {
    return nonSeeded[0]!;
  }
  const ids = roots.map((r) => r.project_root).join(", ");
  throw new CatalogPathError(
    `project_root is required when multiple catalog roots are configured (${ids})`,
    "unknown_project_root",
    registered,
  );
}

function workspaceRoot(roots: CatalogRoot[]): CatalogRoot | undefined {
  return roots.find((r) => r.kind === "workspace");
}

const NOT_OWNED_MESSAGE =
  "This project root is not this owner's to write: it is another owner's, the Host workspace, or a shared catalog";

function notOwned(registered: string[]): CatalogPathError {
  return new CatalogPathError(NOT_OWNED_MESSAGE, "project_root_not_owned", registered);
}

/** The default root of an owner other than the Host owner, listed among `options`' roots and ready to write. */
async function ownDefaultWriteRoot(
  options: ResolveCatalogRootsOptions,
  policy: OwnerRoots,
  owner: OwnerScope,
): Promise<{ roots: CatalogRoot[]; wireRoot: CatalogRoot }> {
  let fallback: string;
  try {
    fallback = await policy.defaultRoot(owner);
  } catch (error) {
    if (!isOwnerRootError(error)) throw error;
    const roots = await resolveCatalogRoots(options);
    throw new CatalogPathError(error.message, error.code === "project_root_required" ? "project_root_required" : "project_root_not_owned", roots.map((r) => r.project_root));
  }
  const roots = await resolveCatalogRoots(options);
  const wireRoot = findCatalogRoot(roots, fallback);
  if (wireRoot === undefined || wireRoot.read_only) throw notOwned(roots.map((r) => r.project_root));
  ensureCatalogManifest(wireRoot.path);
  return { roots, wireRoot };
}

/**
 * The root a catalog write goes to. On a Host the owner must own it (`OwnerRoots.owns`), and with no project_root
 * an owner other than the Host owner writes to its own default root, never to the workspace.
 */
export async function resolveDefaultWriteRoot(
  options: ResolveCatalogRootsOptions,
  projectRoot?: string,
): Promise<{ roots: CatalogRoot[]; wireRoot: CatalogRoot }> {
  const policy = catalogPolicy(options.store);
  const owner = policy ? (options.owner ?? getRequestOwner()) : undefined;
  if (projectRoot === undefined && policy && owner && !policy.isHost(owner)) {
    return ownDefaultWriteRoot(options, policy, owner);
  }
  const roots = await resolveCatalogRoots(options);
  const registered = roots.map((r) => r.project_root);

  if (projectRoot !== undefined) {
    const found = findCatalogRoot(roots, projectRoot);
    if (found === undefined) {
      // A root that exists but is not listed for this owner, the hidden workspace included.
      if (
        policy &&
        owner &&
        !policy.isHost(owner) &&
        (projectRoot === WORKSPACE_CATALOG_ID || (path.isAbsolute(projectRoot) && !(await policy.owns(owner, projectRoot))))
      ) {
        throw notOwned(registered);
      }
      throw new CatalogPathError(
        `Unknown project_root: ${projectRoot}`,
        "unknown_project_root",
        registered,
      );
    }
    if (found.kind !== "seeded" && policy && owner && !(await policy.owns(owner, found.path))) {
      throw notOwned(registered);
    }
    if (found.read_only) {
      throw new CatalogPathError(
        `Catalog root ${found.project_root} is read-only`,
        "catalog_root_read_only",
        registered,
      );
    }
    if (found.kind === "workspace" && found.available === false) {
      throw new CatalogPathError(
        found.unavailable_reason ??
          `Workspace catalog is not writable (${found.path})`,
        "unknown_project_root",
        registered,
      );
    }
    return { roots, wireRoot: found };
  }

  const ws = workspaceRoot(roots);
  if (ws === undefined || ws.available === false) {
    const writable = roots.filter((r) => !r.read_only && r.available !== false);
    if (writable.length === 1) return { roots, wireRoot: writable[0]! };
    throw new CatalogPathError(
      ws?.unavailable_reason ??
        "Workspace catalog is unavailable; set project_root explicitly",
      "unknown_project_root",
      registered,
    );
  }
  if (policy && owner && !(await policy.owns(owner, ws.path))) throw notOwned(registered);
  return { roots, wireRoot: ws };
}

/** Throws `project_root_not_owned` unless the owner of `options` may write `rootPath`'s catalog files. */
export async function assertOwnedCatalogRoot(
  options: ResolveCatalogRootsOptions,
  rootPath: string,
): Promise<void> {
  const policy = catalogPolicy(options.store);
  if (!policy || (await policy.owns(options.owner ?? getRequestOwner(), rootPath))) return;
  const roots = await resolveCatalogRoots(options);
  throw notOwned(roots.map((r) => r.project_root));
}

/**
 * Shared helper: resolveCatalogRoots → selectCatalogRootForStart.
 * All network-surface start-input call sites use this to avoid the hand-copy sequence.
 */
export async function resolveCatalogStartInput(
  options: ResolveCatalogRootsOptions,
  projectRoot?: string,
): Promise<{ roots: CatalogRoot[]; wireRoot: CatalogRoot }> {
  const roots = await resolveCatalogRoots(options);
  const wireRoot = selectCatalogRootForStart(roots, projectRoot);
  return { roots, wireRoot };
}

/**
 * Like resolveCatalogStartInput but additionally refuses read-only roots.
 * Used by write surfaces (POST /api/stages, POST /api/pipelines).
 */
export async function resolveWritableCatalogRoot(
  options: ResolveCatalogRootsOptions,
  projectRoot?: string,
): Promise<{ roots: CatalogRoot[]; wireRoot: CatalogRoot }> {
  return resolveDefaultWriteRoot(options, projectRoot);
}

/**
 * Local CLI control: turn a cwd-resolved filesystem path into a catalog-relative
 * wire path + project_root so the network surface does not see an absolute path.
 */
export function relativizeLocalPathForNetwork(
  cwd: string,
  inputPath: string,
): { path: string; project_root: string } {
  const abs = realProjectRoot(path.resolve(cwd, inputPath));
  const cwdAbs = realProjectRoot(cwd);
  const rel = path.relative(cwdAbs, abs);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(
      `Path ${abs} is outside CLI cwd ${cwdAbs}; run from the project root, pass a path under cwd, or use an inline definition on the Host API`,
    );
  }
  return {
    path: rel === "" ? "." : rel.replace(/\\/g, "/"),
    project_root: cwdAbs,
  };
}
