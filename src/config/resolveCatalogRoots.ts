import { normalizeProjectRoot } from "../runstore/normalizeCatalogPath.js";
import { getRequestOwner } from "../owner/context.js";
import path from "node:path";
import { realProjectRoot } from "../agents/projectRoot.js";
import { isOwnerRootError } from "../agents/ownerRoots.js";
import { catalogPolicy } from "./catalogPolicy.js";
import { constants } from "node:fs";
import { access } from "node:fs/promises";
import type { RunStore } from "../runstore/port.js";
import {
  WORKSPACE_CATALOG_ID,
  lastWorkspaceProvisionResult,
  workspaceCatalogPath,
  type WorkspaceCatalogState,
} from "../project/workspaceCatalog.js";
import type { OwnerScope } from "../owner/ownerScope.js";

export type CatalogRootKind = "registered" | "seeded" | "workspace";

export type CatalogRoot = {
  /** Wire id: absolute path for registered; symbolic id for seeded (e.g. "examples"). */
  project_root: string;
  /** Absolute filesystem path used for browsing. */
  path: string;
  kind: CatalogRootKind;
  read_only: boolean;
  /** False when workspace provisioning failed at boot, or a registered folder cannot be read on this Host. */
  available?: boolean;
  unavailable_reason?: string;
};

export type ResolveCatalogRootsOptions = {
  store: RunStore;
  /** Whose registered projects are catalog roots. Default: the request's owner. */
  owner?: OwnerScope;
  /** Unused for catalog membership; retained so call sites may still pass Host cwd. */
  bootCwd?: string;
  /** Optional seeded roots (U10); default none. */
  seededRoots?: Array<{ id: string; path: string }>;
  /** Host record of the last workspace provision. Absent means no recorded failure. */
  workspace?: WorkspaceCatalogState;
};

export const REGISTERED_ROOT_MISSING_REASON = "This folder is not on this Host";

/**
 * Root set = registered store roots ∪ seeded roots.
 * Wire project_root for seeded is the symbolic id; store/capacity use absolute paths.
 *
 * On a Host (`catalogPolicy`), a root the owner does not own is read-only, and one it may not read is left out.
 * The workspace catalog is the Host owner's: another owner reads it, or, when the Host names that owner a default
 * root, does not see it and has that root listed instead.
 */
export async function resolveCatalogRoots(
  options: ResolveCatalogRootsOptions,
): Promise<CatalogRoot[]> {
  const roots: CatalogRoot[] = [];
  const seenPaths = new Set<string>();
  const seededRoots = options.seededRoots ?? [];

  const workspaceAbs = realProjectRoot(workspaceCatalogPath());

  const owner = options.owner ?? getRequestOwner();
  const policy = catalogPolicy(options.store);
  const otherOwner = policy !== undefined && !policy.isHost(owner);
  const hasNamedDefault = otherOwner && (await policy.namedDefaultFor(owner)) !== undefined;
  if (hasNamedDefault) {
    // Listed from the first request: this registers it. One another owner holds is not listed.
    await policy.defaultRoot(owner).catch((error: unknown) => {
      if (!isOwnerRootError(error)) throw error;
    });
  }
  let registered: string[] = [];
  try {
    registered = await options.store.listRegisteredProjects(owner);
  } catch {
    registered = [];
  }
  for (const root of registered) {
    // Listed as the run store spells it; compared as the filesystem does.
    const abs = normalizeProjectRoot(root);
    const identity = realProjectRoot(abs);
    if (seenPaths.has(identity) || identity === workspaceAbs) continue;
    seenPaths.add(identity);
    const access = policy ? await policy.accessOfRegistered(owner, abs) : "owner";
    if (access === "none") continue;
    // A registered folder this Host cannot read (deleted, or never on this machine) is listed but never chosen.
    const readable = await isRootReadable(abs);
    roots.push({
      project_root: abs,
      path: abs,
      kind: "registered",
      read_only: access !== "owner",
      ...(readable ? {} : { available: false, unavailable_reason: REGISTERED_ROOT_MISSING_REASON }),
    });
  }

  if (!hasNamedDefault && !seenPaths.has(workspaceAbs)) {
    seenPaths.add(workspaceAbs);
    const provision = options.workspace ? lastWorkspaceProvisionResult(options.workspace) : undefined;
    const available = provision === undefined || provision.ok;
    roots.push({
      project_root: WORKSPACE_CATALOG_ID,
      path: workspaceCatalogPath(),
      kind: "workspace",
      read_only: otherOwner,
      available,
      ...(provision !== undefined && !provision.ok && provision.reason
        ? { unavailable_reason: provision.reason }
        : {}),
    });
  }

  seenPaths.add(workspaceAbs);
  for (const seeded of seededRoots) {
    const abs = normalizeProjectRoot(seeded.path);
    if (seenPaths.has(realProjectRoot(abs))) continue;
    seenPaths.add(realProjectRoot(abs));
    roots.push({
      project_root: seeded.id,
      path: abs,
      kind: "seeded",
      read_only: true,
    });
  }

  return roots;
}

export async function isRootReadable(rootPath: string): Promise<boolean> {
  try {
    await access(rootPath, constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

export function findCatalogRoot(
  roots: CatalogRoot[],
  projectRoot: string,
): CatalogRoot | undefined {
  if (!path.isAbsolute(projectRoot)) {
    return roots.find((r) => r.project_root === projectRoot);
  }
  const normalized = normalizeProjectRoot(projectRoot);
  const resolved = path.resolve(projectRoot);
  const spelled = roots.find(
    (r) =>
      r.project_root === projectRoot ||
      r.path === projectRoot ||
      r.project_root === resolved ||
      r.path === resolved ||
      r.project_root === normalized ||
      r.path === normalized,
  );
  // Another spelling of the same folder (letter case) still names it.
  if (spelled) return spelled;
  const identity = realProjectRoot(projectRoot);
  return roots.find((r) => realProjectRoot(r.path) === identity);
}
