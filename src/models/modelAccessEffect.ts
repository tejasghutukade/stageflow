import { Context, Effect, Layer } from "effect";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { toUntypedFailure, type UntypedFailure } from "../effect/errorTag.js";
import {
  ModelAccessError,
  type ModelAccess,
  type OpenModelRuntimeInput,
} from "./modelAccess.js";

export type ModelAccessFailure = ModelAccessError | UntypedFailure;

function asModelAccessFailure(cause: unknown): ModelAccessFailure {
  if (cause instanceof ModelAccessError) return cause;
  if (cause instanceof Error) return toUntypedFailure(cause);
  return new ModelAccessError("MODEL_ACCESS_OWNER_UNSUPPORTED");
}

export class ModelAccessService extends Context.Service<
  ModelAccessService,
  {
    readonly openModelRuntime: (
      input: OpenModelRuntimeInput,
    ) => Effect.Effect<ModelRuntime | undefined, ModelAccessFailure>;
  }
>()("stageflow/ModelAccess") {}

export const modelAccessFromInstance = (access: ModelAccess) =>
  Layer.succeed(ModelAccessService, {
    openModelRuntime: (input) =>
      Effect.tryPromise({
        try: () => access.openModelRuntime(input),
        catch: asModelAccessFailure,
      }),
  });
