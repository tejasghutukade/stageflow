import { Context, Effect, Layer } from "effect";
import type { TriggerFireEvent, TriggerSourcePort } from "./triggerPort.js";

export class TriggerSourceService extends Context.Service<
  TriggerSourceService,
  {
    readonly start: (
      onFire: (event: TriggerFireEvent) => Promise<void>,
    ) => Effect.Effect<void, Error>;
    readonly stop: () => Effect.Effect<void, Error>;
  }
>()("stageflow/TriggerSource") {}

function asError(cause: unknown): Error {
  return cause instanceof Error ? cause : new Error("trigger source failed");
}

export const triggerSourceFromInstance = (source: TriggerSourcePort) =>
  Layer.succeed(TriggerSourceService, {
    start: (onFire) =>
      Effect.tryPromise({
        try: () => source.start(onFire),
        catch: asError,
      }),
    stop: () =>
      Effect.tryPromise({
        try: () => source.stop(),
        catch: asError,
      }),
  });
