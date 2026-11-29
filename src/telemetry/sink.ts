import type { TelemetryEventName, TelemetryPropertyValue } from "./registry.js";

export type TelemetryEventRecord = {
  name: TelemetryEventName;
  properties: Readonly<Record<string, TelemetryPropertyValue>>;
};

export type TelemetrySink = {
  send(events: readonly TelemetryEventRecord[], signal: AbortSignal): Promise<void>;
};

export const noopTelemetrySink: TelemetrySink = {
  async send() {},
};
