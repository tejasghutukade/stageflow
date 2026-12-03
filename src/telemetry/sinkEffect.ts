import { Context, Effect, Layer } from "effect";
import { toUntypedFailure, type UntypedFailure } from "../effect/errorTag.js";
import type { TelemetryEventRecord, TelemetrySink } from "./sink.js";

export class TelemetrySinkService extends Context.Service<
  TelemetrySinkService,
  {
    readonly send: (
      events: readonly TelemetryEventRecord[],
    ) => Effect.Effect<void, UntypedFailure>;
  }
>()("stageflow/TelemetrySink") {}

export const telemetrySinkFromInstance = (sink: TelemetrySink) =>
  Layer.succeed(TelemetrySinkService, {
    send: (events) =>
      Effect.tryPromise({
        try: (signal) => sink.send(events, signal),
        catch: (cause) => toUntypedFailure(cause, "telemetry send failed"),
      }),
  });
