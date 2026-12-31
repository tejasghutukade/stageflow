import { getRequestOwner } from "../owner/context.js";
import { resolveCatalogRoots } from "../config/resolveCatalogRoots.js";
import { findCatalogTrigger } from "../config/triggerCatalog.js";
import type { RunStore } from "../runstore/port.js";
import type { CatalogDefinitionService } from "./definitionService.js";

/**
 * Syncs every catalog root of the request's owner before triggers or evals are read from them, when that kind
 * lives in the store. A root that fails is logged and reads as the files it has.
 */
export async function syncCatalogRoots(
  service: CatalogDefinitionService | undefined,
  store: RunStore,
  kind: "triggers" | "evals",
): Promise<void> {
  if (!service?.kinds()[kind]) return;
  const owner = getRequestOwner();
  for (const root of await resolveCatalogRoots({ store, owner })) {
    if (root.kind === "seeded") continue;
    await service.sync(owner, root.path).catch((error: unknown) => {
      console.error(`catalog definition sync failed for ${root.path}`, error);
    });
  }
}

/** A Host write to one project root, stored when the root's definitions live in the store. */
export function writeCatalogRoot<T>(
  service: CatalogDefinitionService | undefined,
  projectRoot: string,
  run: () => Promise<T>,
): Promise<T> {
  return service ? service.write(getRequestOwner(), projectRoot, run) : run();
}

/** `writeCatalogRoot` for an edit that names a trigger. One that is not found writes nothing: `run` reports it. */
export async function writeCatalogTrigger<T>(
  service: CatalogDefinitionService | undefined,
  trigger: { store: RunStore; bootCwd: string; triggerId: string; projectRootFilter?: string | undefined },
  run: () => Promise<T>,
): Promise<T> {
  if (!service?.enabled) return run();
  const { projectRootFilter, ...lookup } = trigger;
  const located = await findCatalogTrigger({ ...lookup, ...(projectRootFilter !== undefined ? { projectRootFilter } : {}) });
  return located.ok ? writeCatalogRoot(service, located.match.rootPath, run) : run();
}
