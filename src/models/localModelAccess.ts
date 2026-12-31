import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { LOCAL_OWNER, sameOwner } from "../owner/ownerScope.js";
import { currentAuthPath } from "../runtime/credentialBinding.js";
import { AZURE_PROVIDER, LEGACY_AZURE_PROVIDER } from "./legacyModelRefs.js";
import { ModelAccessError, type ModelAccess } from "./modelAccess.js";

type CreateModelRuntime = (options: {
  authPath: string;
  modelsPath: string;
  refreshOnCreate?: boolean;
}) => Promise<ModelRuntime>;

export type LocalModelAccessOptions = {
  resolveAuthPath: () => string;
  /** Test seam: replaces Pi's runtime factory. */
  create?: CreateModelRuntime;
  /** Test seam: replaces the auth.json existence check. */
  exists?: (file: string) => boolean;
};

function hasKey(file: string, pick: (json: Record<string, unknown>) => unknown): boolean {
  try {
    const entries = pick(JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>);
    return entries !== null && typeof entries === "object" && Object.hasOwn(entries, LEGACY_AZURE_PROVIDER);
  } catch {
    return false;
  }
}

/**
 * Keeps an Azure key or models.json entry saved under the provider's old id working: the old id stays available as a
 * provider of its own. The files are not rewritten. Installs that never used the old id do not see it.
 */
function keepLegacyAzure(runtime: ModelRuntime, authPath: string, modelsPath: string): void {
  if (!hasKey(authPath, (json) => json) && !hasKey(modelsPath, (json) => json.providers)) return;
  const azure = builtinProviders().find((provider) => provider.id === AZURE_PROVIDER);
  if (azure === undefined) return;
  runtime.registerNativeProvider({
    ...azure,
    id: LEGACY_AZURE_PROVIDER,
    name: "Azure OpenAI",
    getModels: () => azure.getModels().map((model) => ({ ...model, provider: LEGACY_AZURE_PROVIDER })),
    getAllModels: undefined,
  });
}

export function createLocalModelAccess(options: LocalModelAccessOptions): ModelAccess {
  const create: CreateModelRuntime = options.create ?? ((input) => ModelRuntime.create(input));
  const exists = options.exists ?? existsSync;
  return {
    async openModelRuntime(input) {
      if (!sameOwner(input.owner, LOCAL_OWNER)) {
        throw new ModelAccessError("MODEL_ACCESS_OWNER_UNSUPPORTED");
      }
      const authPath = input.binding?.authPath ?? options.resolveAuthPath();
      // Pi creates auth.json when it is missing; callers that only read must not create it.
      if (input.ifExists === true && !exists(authPath)) return undefined;
      const modelsPath = path.join(path.dirname(authPath), "models.json");
      const runtime = await create({
        authPath,
        // Pi otherwise resolves models.json from getAgentDir(), which a stage worker seals to an empty
        // per-attempt sandbox dir. Keep it beside auth.json so custom providers defined there (for
        // example a self-hosted OpenAI-compatible gateway) stay usable, and so every caller sees the same layout.
        modelsPath,
        ...(input.refreshOnCreate !== undefined ? { refreshOnCreate: input.refreshOnCreate } : {}),
      });
      keepLegacyAzure(runtime, authPath, modelsPath);
      return runtime;
    },
  };
}

/** Local model access resolved against the Host's current credential binding. */
export function createHostModelAccess(): ModelAccess {
  return createLocalModelAccess({ resolveAuthPath: currentAuthPath });
}
