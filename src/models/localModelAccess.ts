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

function hasLegacyKey(authPath: string): boolean {
  try {
    return Object.hasOwn(JSON.parse(readFileSync(authPath, "utf8")) as object, LEGACY_AZURE_PROVIDER);
  } catch {
    return false;
  }
}

/**
 * Keeps an Azure key or models.json entry saved under the provider's old id working: the old id stays available as a
 * provider of its own. The files are not rewritten. Installs that never used the old id do not see it.
 */
function keepLegacyAzure(runtime: ModelRuntime, authPath: string): void {
  // models.json may hold comments, so its entry is read as Pi parsed it, from the private ModelRuntime.config field.
  const { config } = runtime as unknown as { config?: { getProvider?: (id: string) => unknown } };
  if (config?.getProvider?.(LEGACY_AZURE_PROVIDER) === undefined && !hasLegacyKey(authPath)) return;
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
      const runtime = await create({
        authPath,
        // Pi otherwise resolves models.json from getAgentDir(), which a stage worker seals to an empty
        // per-attempt sandbox dir. Keep it beside auth.json so custom providers defined there (for
        // example a self-hosted OpenAI-compatible gateway) stay usable, and so every caller sees the same layout.
        modelsPath: path.join(path.dirname(authPath), "models.json"),
        ...(input.refreshOnCreate !== undefined ? { refreshOnCreate: input.refreshOnCreate } : {}),
      });
      keepLegacyAzure(runtime, authPath);
      return runtime;
    },
  };
}

/** Local model access resolved against the Host's current credential binding. */
export function createHostModelAccess(): ModelAccess {
  return createLocalModelAccess({ resolveAuthPath: currentAuthPath });
}
