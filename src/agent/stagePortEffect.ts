import { Context, Effect, Layer } from "effect";
import { toUntypedFailure, UntypedFailure } from "../effect/errorTag.js";
import type { ModelAccessError } from "../models/modelAccess.js";
import type { ProviderAuthError } from "./providerAuth.js";
import type {
  StageHandle,
  StageHandleCloseOptions,
  StageHandleEvent,
  StagePort,
  StageRunInput,
} from "./port.js";

export type StagePortFailure = ModelAccessError | ProviderAuthError | UntypedFailure;

const asCloseError = toUntypedFailure;

export class StagePortService extends Context.Service<
  StagePortService,
  {
    readonly open: (input: StageRunInput) => Effect.Effect<StageHandle, StagePortFailure>;
    readonly close: (
      handle: StageHandle,
      options?: StageHandleCloseOptions,
    ) => Effect.Effect<void, StagePortFailure>;
    readonly next: (handle: StageHandle) => Effect.Effect<StageHandleEvent, StagePortFailure>;
  }
>()("stageflow/StagePort") {}

export function stagePortFromInstance(port: Pick<StagePort, "openStage">) {
  return Layer.succeed(StagePortService, {
    open: (input) =>
      Effect.try({
        try: () => port.openStage(input),
        catch: asCloseError,
      }),
    close: (handle, options) =>
      Effect.tryPromise({
        try: () => handle.close(options),
        catch: asCloseError,
      }),
    next: (handle) =>
      Effect.tryPromise({
        try: () => handle.next(),
        catch: asCloseError,
      }),
  });
}

export function stageHandleLayer(_handle: StageHandle) {
  return Layer.succeed(StagePortService, {
    open: () => Effect.fail(new UntypedFailure({ message: "stageHandleLayer does not open" })),
    close: (handle, options) =>
      Effect.tryPromise({
        try: () => handle.close(options),
        catch: asCloseError,
      }),
    next: (handle) =>
      Effect.tryPromise({
        try: () => handle.next(),
        catch: asCloseError,
      }),
  });
}
