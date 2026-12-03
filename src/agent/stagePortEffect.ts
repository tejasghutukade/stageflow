import { Context, Effect, Layer } from "effect";
import type {
  StageHandle,
  StageHandleCloseOptions,
  StageHandleEvent,
  StagePort,
  StageRunInput,
} from "./port.js";

function asCloseError(cause: unknown): Error {
  if (cause instanceof Error) return cause;
  return new Error(String(cause));
}

export class StagePortService extends Context.Service<
  StagePortService,
  {
    readonly open: (input: StageRunInput) => Effect.Effect<StageHandle, Error>;
    readonly close: (
      handle: StageHandle,
      options?: StageHandleCloseOptions,
    ) => Effect.Effect<void, Error>;
    readonly next: (handle: StageHandle) => Effect.Effect<StageHandleEvent, Error>;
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
    open: () => Effect.fail(new Error("stageHandleLayer does not open")),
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
