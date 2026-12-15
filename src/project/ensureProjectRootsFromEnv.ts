import path from "node:path";
import type { RunStore } from "../runstore/port.js";
import { projectAwait } from "./projectEffect.js";
import type { OwnerScope } from "../owner/ownerScope.js";

export function parseEnsureProjectRootsEnv(
  env: NodeJS.ProcessEnv,
): string[] {
  const raw = env.STAGEFLOW_ENSURE_PROJECT_ROOTS?.trim();
  if (!raw) return [];
  return raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

export function ensureProjectRootsFromEnv(
  env: NodeJS.ProcessEnv,
  store: RunStore,
  owner: OwnerScope,
): Promise<void> {
  return projectAwait(async () => {
    for (const entry of parseEnsureProjectRootsEnv(env)) {
      const abs = path.resolve(entry);
      try {
        await store.ensureProject(owner, abs);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.warn(`stageflow: could not register project_root ${abs}: ${message}`);
      }
    }
  });
}
