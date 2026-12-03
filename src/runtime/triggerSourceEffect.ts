import { Context, Effect, Layer } from "effect";
import { toUntypedFailure, type UntypedFailure } from "../effect/errorTag.js";
import type { TriggerFireEvent, TriggerSourcePort } from "./triggerPort.js";

export class TriggerSourceService extends Context.Service<
  TriggerSourceService,
  {
    readonly start: (
      onFire: (event: TriggerFireEvent) => Promise<void>,
    ) => Effect.Effect<void, UntypedFailure>;
    readonly stop: () => Effect.Effect<void, UntypedFailure>;
  }
>()("stageflow/TriggerSource") {}

function asError(cause: unknown): UntypedFailure {
  return toUntypedFailure(cause, "trigger source failed");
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
