import { validateTelemetryEvent, type TelemetryEventName, type TelemetryPropertyValue } from "./registry.js";
import type { TelemetryEventRecord, TelemetrySink } from "./sink.js";

export type FakeTelemetrySink = TelemetrySink & {
  readonly events: TelemetryEventRecord[];
  readonly batches: TelemetryEventRecord[][];
  fail(error?: unknown): void;
  hang(): void;
};

export function createFakeTelemetrySink(): FakeTelemetrySink {
  const events: TelemetryEventRecord[] = [];
  const batches: TelemetryEventRecord[][] = [];
  let mode: "ok" | "fail" | "hang" = "ok";
  let failure: unknown = new Error("telemetry sink failed");

  return {
    events,
    batches,
    fail(error) {
      mode = "fail";
      if (error !== undefined) failure = error;
    },
    hang() {
      mode = "hang";
    },
    async send(batch, signal) {
      if (signal.aborted) throw new Error("telemetry send aborted");
      if (mode === "fail") throw failure;
      if (mode === "hang") {
        await new Promise<void>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new Error("telemetry send aborted")), { once: true });
        });
        return;
      }
      for (const event of batch) {
        const validated = validateTelemetryEvent(event.name, event.properties);
        if (!validated.ok) {
          throw new Error(`telemetry sink rejected ${validated.reason}`);
        }
      }
      const copy = batch.map((event) => ({
        name: event.name as TelemetryEventName,
        properties: { ...event.properties } as Record<string, TelemetryPropertyValue>,
      }));
      batches.push(copy);
      events.push(...copy);
    },
  };
}
