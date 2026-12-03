import { Context, Effect, Layer } from "effect";
import type { TelemetryEventRecord, TelemetrySink } from "./sink.js";

export class TelemetrySinkService extends Context.Service<
  TelemetrySinkService,
  {
    readonly send: (
      events: readonly TelemetryEventRecord[],
    ) => Effect.Effect<void, Error>;
  }
>()("stageflow/TelemetrySink") {}

export const telemetrySinkFromInstance = (sink: TelemetrySink) =>
  Layer.succeed(TelemetrySinkService, {
    send: (events) =>
      Effect.tryPromise({
        try: (signal) => sink.send(events, signal),
        catch: (cause) => (cause instanceof Error ? cause : new Error("telemetry send failed")),
      }),
  });
