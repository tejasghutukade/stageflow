import path from "node:path";
import { isPathWithin, realpathOfNearest } from "../agents/projectRoot.js";
import { isConfinedOwner, workshopRoots } from "../owner/context.js";

/**
 * Workshop builds and autosaves tied to a project root belong to that root's owner; untied ones are the Host
 * owner's. True when the current owner may list, read and change state tied to `projectRoot`.
 */
export function mayUseWorkshopRoot(projectRoot: string | null | undefined): boolean {
  if (!isConfinedOwner()) return true;
  if (!projectRoot || !path.isAbsolute(projectRoot)) return false;
  const root = realpathOfNearest(projectRoot);
  return workshopRoots().folders.some((folder) => isPathWithin(folder, root));
}
