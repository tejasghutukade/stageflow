import { Context, Layer, ManagedRuntime } from "effect";
import type { RunStore } from "../runstore/port.js";
import { RunStoreService, runStoreFromInstance } from "../runstore/runStoreEffect.js";
import type { TelemetryEmitter } from "../telemetry/emitter.js";

export class HostTelemetryService extends Context.Service<
  HostTelemetryService,
  { readonly emitter: TelemetryEmitter }
>()("stageflow/HostTelemetry") {}

export type HostServices = HostTelemetryService | RunStoreService;

export type HostRuntime = ManagedRuntime.ManagedRuntime<HostServices, never>;

export type HostLayerDeps = {
  telemetry: TelemetryEmitter;
  store: RunStore;
};

export function hostLayer(deps: HostLayerDeps): Layer.Layer<HostServices> {
  return Layer.mergeAll(
    Layer.succeed(HostTelemetryService, { emitter: deps.telemetry }),
    runStoreFromInstance(deps.store),
  );
}

export function createHostRuntime(deps: HostLayerDeps): HostRuntime {
  return ManagedRuntime.make(hostLayer(deps));
}
