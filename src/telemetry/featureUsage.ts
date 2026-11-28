import { getHostTelemetry } from "./emitter.js";
import type { TelemetryFeature } from "./registry.js";

const reported = new Set<TelemetryFeature>();

export function noteFeatureUsed(feature: TelemetryFeature): void {
  try {
    if (reported.has(feature)) return;
    reported.add(feature);
    const enqueued = getHostTelemetry().emit("feature_used", { feature });
    if (!enqueued) reported.delete(feature);
  } catch {
    reported.delete(feature);
  }
}

export function resetFeatureUsageForTests(): void {
  reported.clear();
}
