import { Context, Effect, Layer } from "effect";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import {
  ModelAccessError,
  type ModelAccess,
  type OpenModelRuntimeInput,
} from "./modelAccess.js";

function asModelAccessFailure(cause: unknown): Error {
  if (cause instanceof ModelAccessError) return cause;
  if (cause instanceof Error) return cause;
  return new ModelAccessError("MODEL_ACCESS_OWNER_UNSUPPORTED");
}

export class ModelAccessService extends Context.Service<
  ModelAccessService,
  {
    readonly openModelRuntime: (
      input: OpenModelRuntimeInput,
    ) => Effect.Effect<ModelRuntime | undefined, Error>;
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
