export type TelemetryBatchEvent = {
  name: string;
  properties: Record<string, string | number | boolean>;
  timestamp: string;
};

export type TelemetryBatch = {
  installId: string;
  events: TelemetryBatchEvent[];
};

export type TelemetrySink = {
  send(batch: TelemetryBatch, signal: AbortSignal): Promise<void>;
};

export const noopTelemetrySink: TelemetrySink = {
  async send() {},
};

export type FakeTelemetrySink = TelemetrySink & {
  batches: TelemetryBatch[];
  failNext(error?: unknown): void;
  hangNext(): void;
};

export function createFakeTelemetrySink(): FakeTelemetrySink {
  const batches: TelemetryBatch[] = [];
  let failure: unknown | undefined;
  let fail = false;
  let hang = false;
  return {
    batches,
    failNext(error?: unknown) {
      fail = true;
      failure = error ?? new Error("telemetry sink failed");
    },
    hangNext() {
      hang = true;
    },
    async send(batch, signal) {
      if (fail) {
        fail = false;
        const error = failure;
        failure = undefined;
        throw error;
      }
      if (hang) {
        hang = false;
        await new Promise<void>((_resolve, reject) => {
          const abort = () => reject(new Error("telemetry send timed out"));
          if (signal.aborted) {
            abort();
            return;
          }
          signal.addEventListener("abort", abort, { once: true });
        });
        return;
      }
      batches.push(batch);
    },
  };
}
