import { createHostModelAccess } from "../../../models/localModelAccess.js";
import type { ModelAccess } from "../../../models/modelAccess.js";
import { getRequestOwner } from "../../../owner/context.js";
import type { OwnerScope } from "../../../owner/ownerScope.js";
import { resolveCredentialBinding } from "../../../runtime/credentialBinding.js";
import type { JudgeMapping } from "../../judgeProviders.js";
import { readAuthKey } from "../../providerKeys.js";
import type { JudgePrice } from "./normalize.js";

export type JudgeKeyResolver = (
  mapping: JudgeMapping,
  projectRoot: string,
) => Promise<string | undefined> | string | undefined;

export type JudgePriceLoader = (
  modelIds: readonly string[],
  projectRoot: string,
) => Promise<Map<string, JudgePrice>>;

export const defaultResolveJudgeKey: JudgeKeyResolver = (mapping, projectRoot) => {
  const fromStore = readAuthKey(resolveCredentialBinding(projectRoot).authPath, mapping.stageflowProvider);
  if (fromStore !== undefined) return fromStore;
  const fromEnv = process.env[mapping.envVar];
  return fromEnv !== undefined && fromEnv.trim().length > 0 ? fromEnv.trim() : undefined;
};

export function createJudgePriceLoader(access: ModelAccess, owner: OwnerScope): JudgePriceLoader {
  return async (modelIds) => {
    const prices = new Map<string, JudgePrice>();
    if (modelIds.length === 0) return prices;
    try {
      const runtime = await access.openModelRuntime({
        owner,
        purpose: "eval-prices",
        refreshOnCreate: false,
        ifExists: true,
      });
      if (runtime === undefined) return prices;
      for (const id of modelIds) {
        const slash = id.indexOf("/");
        const model = runtime
          .getModels(id.slice(0, slash))
          .find((candidate) => candidate.id === id.slice(slash + 1));
        const cost = model?.cost;
        if (cost !== undefined && typeof cost.input === "number" && typeof cost.output === "number") {
          prices.set(id, { inputPerMillion: cost.input, outputPerMillion: cost.output });
        }
      }
    } catch {
      return prices;
    }
    return prices;
  };
}

export const defaultLoadJudgePrices: JudgePriceLoader = (modelIds, projectRoot) =>
  createJudgePriceLoader(createHostModelAccess(), getRequestOwner())(modelIds, projectRoot);
