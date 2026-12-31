import { accessSync, constants, lstatSync, mkdirSync, readlinkSync, realpathSync } from "node:fs";
import path from "node:path";
import { isConfinedOwner } from "../owner/context.js";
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
    resolved = realpathSync.native(resolved);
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

/**
 * A root's identity: its real path as the filesystem spells it, so links and, on a case-insensitive filesystem,
 * other letter cases of one directory compare equal. A missing root keys by its resolved path.
 */
export function realProjectRoot(projectRoot: string): string {
  const resolved = path.resolve(projectRoot);
  try {
    return realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}

/** Where a link that leads nowhere yet points, or `undefined` when `file` is not a link. */
function linkTarget(file: string): string | undefined {
  try {
    return lstatSync(file).isSymbolicLink() ? path.resolve(path.dirname(file), readlinkSync(file)) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * `realProjectRoot` for a path that may not exist yet: every existing part is resolved, links that lead nowhere yet
 * included, so it names where a write would land.
 */
export function realpathOfNearest(target: string, links = 0): string {
  let existing = path.resolve(target);
  const rest: string[] = [];
  for (;;) {
    try {
      return path.join(realpathSync.native(existing), ...rest.reverse());
    } catch {
      const pointed = links < 40 ? linkTarget(existing) : undefined;
      if (pointed !== undefined) return realpathOfNearest(path.join(pointed, ...rest.reverse()), links + 1);
      const parent = path.dirname(existing);
      if (parent === existing) return path.resolve(target);
      rest.push(path.basename(existing));
      existing = parent;
    }
  }
}

export function isPathWithin(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function realOrResolve(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

export function isInsideProjectRoot(projectRoot: string, candidate: string): boolean {
  // A confined owner's path is followed through every link, so a file not yet written cannot leave the root.
  const real = isConfinedOwner() ? (p: string) => realpathOfNearest(p) : realOrResolve;
  return isPathWithin(real(projectRoot), real(candidate));
}

/** True when writing `target` for an owner other than the Host owner would leave `projectRoot`. */
export function escapesConfinedRoot(projectRoot: string, target: string): boolean {
  return isConfinedOwner() && !isInsideProjectRoot(projectRoot, target);
}

/** Creates a project root an embedding Host named for an owner, so it can be registered. */
export function ensureProjectRootDirectory(projectRoot: string): void {
  mkdirSync(projectRoot, { recursive: true });
}
