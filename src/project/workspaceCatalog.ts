import { accessSync, constants, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { globalStageflowHome } from "./globalHome.js";

export const WORKSPACE_CATALOG_ID = "workspace";

/** Written into a workspace created by this install; starters are copied once, then it is removed. */
export const STARTERS_PENDING_FILE = ".starters-pending";

export type WorkspaceProvisionResult = {
  path: string;
  ok: boolean;
  reason?: string;
};

export type WorkspaceCatalogState = {
  last(): WorkspaceProvisionResult | undefined;
  ensure(home?: string): WorkspaceProvisionResult;
};

export function createWorkspaceCatalogState(): WorkspaceCatalogState {
  let lastProvisionResult: WorkspaceProvisionResult | undefined;
  return {
    last: () => lastProvisionResult,
    ensure(home) {
      const result = ensureWorkspaceCatalog(home);
      lastProvisionResult = result;
      return result;
    },
  };
}

export function lastWorkspaceProvisionResult(state: WorkspaceCatalogState): WorkspaceProvisionResult | undefined {
  return state.last();
}

export function workspaceCatalogPath(home?: string): string {
  return path.join(home ?? globalStageflowHome(), "workspace");
}

function workspaceManifestYaml(): string {
  return `version: 1
catalog:
  pipelines:
    - .
  tasks:
    - .
  patterns:
    pipeline: "*.pipeline.yaml"
    task: "*.task.yaml"
`;
}

/** Writes the workspace manifest into `dir` when it has none, so what is saved there is listed. */
export function ensureCatalogManifest(dir: string): void {
  try {
    writeFileSync(path.join(dir, "stageflow.yaml"), workspaceManifestYaml(), { encoding: "utf8", flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
}

function workspaceNotWritableReason(resolvedPath: string): string {
  const uid = process.getuid?.() ?? 0;
  const gid = process.getgid?.() ?? 0;
  return `Workspace catalog is not writable (${resolvedPath}). Running as uid=${uid} gid=${gid}. Try: sudo chown -R ${uid}:${gid} ${path.dirname(resolvedPath)}`;
}

function isWritableDir(dir: string): boolean {
  try {
    accessSync(dir, constants.W_OK);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      const parent = path.dirname(dir);
      if (parent === dir) return false;
      try {
        accessSync(parent, constants.W_OK);
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }
}

export function ensureWorkspaceCatalog(home?: string): WorkspaceProvisionResult {
  const wsPath = workspaceCatalogPath(home);
  if (!isWritableDir(wsPath)) {
    const result: WorkspaceProvisionResult = {
      path: wsPath,
      ok: false,
      reason: workspaceNotWritableReason(wsPath),
    };
    return result;
  }
  try {
    mkdirSync(wsPath, { recursive: true });
    const manifestPath = path.join(wsPath, "stageflow.yaml");
    try {
      accessSync(manifestPath, constants.F_OK);
    } catch {
      writeFileSync(manifestPath, workspaceManifestYaml(), "utf8");
      // A new workspace gets the starters once a provider is connected (see starters.ts).
      writeFileSync(path.join(wsPath, STARTERS_PENDING_FILE), "", "utf8");
    }
    const result: WorkspaceProvisionResult = { path: wsPath, ok: true };
    return result;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const result: WorkspaceProvisionResult = {
      path: wsPath,
      ok: false,
      reason: `${workspaceNotWritableReason(wsPath)} (${message})`,
    };
    return result;
  }
}
