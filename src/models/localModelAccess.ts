import { existsSync } from "node:fs";
import path from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { LOCAL_OWNER, sameOwner } from "../owner/ownerScope.js";
import { currentAuthPath } from "../runtime/credentialBinding.js";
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
      return create({
        authPath,
        // Pi otherwise resolves models.json from getAgentDir(), which a stage worker seals to an empty
        // per-attempt sandbox dir. Keep it beside auth.json so custom providers defined there (for
        // example a self-hosted OpenAI-compatible gateway) stay usable, and so every caller sees the same layout.
        modelsPath: path.join(path.dirname(authPath), "models.json"),
        ...(input.refreshOnCreate !== undefined ? { refreshOnCreate: input.refreshOnCreate } : {}),
      });
    },
  };
}

/** Local model access resolved against the Host's current credential binding. */
export function createHostModelAccess(): ModelAccess {
  return createLocalModelAccess({ resolveAuthPath: currentAuthPath });
}
