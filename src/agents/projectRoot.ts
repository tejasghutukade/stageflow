import { accessSync, constants, mkdirSync, realpathSync } from "node:fs";
import path from "node:path";
import type { OwnerScope } from "../owner/ownerScope.js";
import { workspaceCatalogPath } from "../project/workspaceCatalog.js";

/**
 * Where agents live when no project is named: the Host's own project, or the workspace catalog
 * when that directory is not writable (a container runs from a read-only install dir).
 */
export function defaultAgentProjectRoot(cwd: string): string {
  try {
    accessSync(cwd, constants.W_OK);
    return cwd;
  } catch {
    return workspaceCatalogPath();
  }
}

/** A project root whose agents one owner keeps: where agent schedules run and public web chat slugs are looked up. */
export type AgentRoot = { owner: OwnerScope; projectRoot: string };

/** Lists the agent roots a Host serves. Called again on every schedule reconcile tick and slug index rebuild. */
export type AgentRootsSource = () => Promise<AgentRoot[]>;

/** One key per owner and directory, so the same root reached by two spellings is served once. */
export function agentRootKey(root: AgentRoot): string {
  let resolved = path.resolve(root.projectRoot);
  try {
    resolved = realpathSync(resolved);
  } catch {
    // a root that does not exist (yet) keys by its resolved path
  }
  return `${root.owner.id}\0${resolved}`;
}

/**
 * The default agent roots: the Host owner's default agent root (`defaultAgentProjectRoot`), then every owner's
 * registered project roots, each owner and directory once. A plain local Host with no other registered project
 * serves exactly its default root, as before.
 */
export function catalogAgentRoots(input: {
  hostOwner: OwnerScope;
  cwd: string;
  registered: () => Promise<Array<{ owner: OwnerScope; row: string }>>;
}): AgentRootsSource {
  return async () => {
    const roots: AgentRoot[] = [{ owner: input.hostOwner, projectRoot: defaultAgentProjectRoot(input.cwd) }];
    const seen = new Set(roots.map(agentRootKey));
    for (const { owner, row } of await input.registered()) {
      const root = { owner, projectRoot: row };
      const key = agentRootKey(root);
      if (seen.has(key)) continue;
      seen.add(key);
      roots.push(root);
    }
    return roots;
  };
}

/** A root's real path, so the same directory reached by two spellings compares equal. A missing root keys by its resolved path. */
export function realProjectRoot(projectRoot: string): string {
  const resolved = path.resolve(projectRoot);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

/** Creates a project root an embedding Host named for an owner, so it can be registered. */
export function ensureProjectRootDirectory(projectRoot: string): void {
  mkdirSync(projectRoot, { recursive: true });
}
