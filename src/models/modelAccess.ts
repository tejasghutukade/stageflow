import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { OwnerScope } from "../owner/ownerScope.js";
import { defineErrorTag } from "../effect/errorTag.js";

/** Why model access is being opened. Recorded for logs and a later gateway; never changes behaviour in the local implementation. */
export type ModelPurpose =
  | "stage"
  | "agent"
  | "agent-judge"
  | "operator"
  | "eval-prices"
  | "catalog"
  | "provider-auth";

export type OpenModelRuntimeInput = {
  owner: OwnerScope;
  purpose: ModelPurpose;
  /** Set only by the stage worker, which already has a per-attempt binding. Everything else leaves it out. */
  binding?: { authPath: string };
  /** Same meaning as Pi's option. Defaults to Pi's default. */
  refreshOnCreate?: boolean;
  /** For catalog: return undefined instead of creating auth.json when none exists. */
  ifExists?: boolean;
};

export interface ModelAccess {
  openModelRuntime(input: OpenModelRuntimeInput): Promise<ModelRuntime | undefined>;
}

export class ModelAccessError extends Error {
  declare readonly _tag: "ModelAccessError";
  constructor(readonly code: "MODEL_ACCESS_OWNER_UNSUPPORTED") {
    super(code);
    this.name = "ModelAccessError";
  }
}

defineErrorTag(ModelAccessError, "ModelAccessError");
