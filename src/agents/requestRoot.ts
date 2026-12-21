import path from "node:path";
import {
  CatalogPathError,
  resolveCatalogStartInput,
  resolveWritableCatalogRoot,
} from "../config/catalogRelativePath.js";
import { resolveCatalogRoots } from "../config/resolveCatalogRoots.js";
import type { OwnerScope } from "../owner/ownerScope.js";
import { getRequestOwner, requestOwnerOr } from "../owner/context.js";
import type { RunStore } from "../runstore/port.js";
import { isOwnerRootError, type OwnerRoots } from "./ownerRoots.js";
import { defaultAgentProjectRoot, realProjectRoot } from "./projectRoot.js";

async function refusal(store: RunStore, owner: OwnerScope, code: "project_root_required" | "project_root_not_owned", message: string): Promise<CatalogPathError> {
  const roots = await resolveCatalogRoots({ store, owner }).catch(() => []);
  return new CatalogPathError(message, code, roots.map((root) => root.project_root));
}

/**
 * The project root an API or MCP call about agents, functions or channels acts on, for `owner`: the named one
 * (a catalog root of that owner, writable for writes) or that owner's default. Either must belong to `owner`
 * (`OwnerRoots`), or a `CatalogPathError` says why: `project_root_required` (no default for this owner),
 * `project_root_not_owned` (another owner's root, the workspace included), or the catalog codes.
 *
 * Without `ownerRoots` (a route surface built without one) this is the old single-owner rule: the Host's default
 * agent root, or a catalog root.
 */
export async function resolveOwnerFileRoot(input: {
  ownerRoots: OwnerRoots | undefined;
  store: RunStore;
  cwd: string;
  owner: OwnerScope;
  requested: string | undefined;
  write: boolean;
}): Promise<string> {
  const { ownerRoots, store, cwd, owner, requested, write } = input;
  let fallback: string | undefined;
  try {
    fallback = ownerRoots ? await ownerRoots.defaultRoot(owner) : defaultAgentProjectRoot(cwd);
  } catch (error) {
    if (!isOwnerRootError(error)) throw error;
    if (requested === undefined) throw await refusal(store, owner, error.code === "project_root_required" ? "project_root_required" : "project_root_not_owned", error.message);
  }
  if (requested === undefined) return fallback!;
  if (fallback !== undefined && (path.resolve(requested) === path.resolve(fallback) || realProjectRoot(requested) === realProjectRoot(fallback))) {
    return fallback;
  }
  const resolved = write
    ? await resolveWritableCatalogRoot({ store, bootCwd: cwd, owner }, requested)
    : await resolveCatalogStartInput({ store, bootCwd: cwd, owner }, requested);
  const root = resolved.wireRoot.path;
  if (ownerRoots && !(await ownerRoots.owns(owner, root))) {
    throw new CatalogPathError("This project root is not this owner's: it is another owner's or a shared catalog, where no agents, functions or channels are kept", "project_root_not_owned", resolved.roots.map((r) => r.project_root));
  }
  return root;
}

/**
 * The default agent root of the owner a call serves (MCP tools, the toolkit, the Guide): the request's owner, else
 * the Host owner. Throws `CatalogPathError` (`project_root_required`) for an owner with no default.
 */
export async function callerDefaultRoot(deps: { ownerRoots?: OwnerRoots | undefined; store: RunStore; cwd: string }): Promise<string> {
  if (!deps.ownerRoots) return defaultAgentProjectRoot(deps.cwd);
  return resolveOwnerFileRoot({
    ownerRoots: deps.ownerRoots,
    store: deps.store,
    cwd: deps.cwd,
    owner: requestOwnerOr(deps.ownerRoots.hostOwner),
    requested: undefined,
    write: false,
  });
}

/** `resolveOwnerFileRoot` for the owner a call serves: the request's owner, else the Host owner. */
export function callerFileRoot(
  deps: { ownerRoots?: OwnerRoots | undefined; store: RunStore; cwd: string },
  requested: string | undefined,
  write: boolean,
): Promise<string> {
  return resolveOwnerFileRoot({
    ownerRoots: deps.ownerRoots,
    store: deps.store,
    cwd: deps.cwd,
    owner: deps.ownerRoots ? requestOwnerOr(deps.ownerRoots.hostOwner) : getRequestOwner(),
    requested,
    write,
  });
}
