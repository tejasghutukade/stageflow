import type { TelemetryConsentState, TelemetryLock } from "./telemetryApi";

export type TelemetryRegistryPropertyListing = {
  name: string;
  type: "number" | "boolean" | "enum" | "duration_bucket";
  description: string;
  optional: boolean;
  values?: string[];
};

export type TelemetryRegistryEventListing = {
  name: string;
  description: string;
  properties: TelemetryRegistryPropertyListing[];
};

export type TelemetryRecentEvent = {
  name: string;
  properties: Record<string, string | number | boolean>;
  state: "queued" | "sent";
  at: string;
};

export type TelemetryHostState = TelemetryConsentState & {
  recent: TelemetryRecentEvent[];
  registry: TelemetryRegistryEventListing[];
};

export function telemetryToggleOn(state: TelemetryConsentState): boolean {
  return state.enabled;
}

export function telemetryToggleDisabled(state: TelemetryConsentState): boolean {
  return state.locked !== null || state.forcedOn;
}

export function telemetryLockReason(locked: TelemetryLock): string | null {
  if (locked === "env") return "An environment variable locks telemetry off.";
  if (locked === "ci") return "CI=true locks telemetry off.";
  return null;
}

export function telemetryForcedOnReason(state: TelemetryConsentState): string | null {
  return state.forcedOn ? "STAGEFLOW_TELEMETRY=1 forces telemetry on." : null;
}

export function telemetryToggleNotice(state: TelemetryConsentState): string | null {
  return telemetryForcedOnReason(state) ?? telemetryLockReason(state.locked);
}

export function formatTelemetryPropertyType(
  property: TelemetryRegistryPropertyListing,
): string {
  if (property.type === "enum" && property.values?.length) {
    return `enum (${property.values.join(", ")})`;
  }
  return property.type.replaceAll("_", " ");
}
