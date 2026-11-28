import {
  validateTelemetryEvent,
  type TelemetryEventName,
  type TelemetryEventProperties,
  type TelemetryPropertyValue,
} from "./registry.js";
import { noopTelemetrySink, type TelemetryEventRecord, type TelemetrySink } from "./sink.js";

export const TELEMETRY_FLUSH_INTERVAL_MS = 60_000;
export const TELEMETRY_BATCH_SIZE = 20;
export const TELEMETRY_SEND_TIMEOUT_MS = 3_000;
export const TELEMETRY_SHUTDOWN_TIMEOUT_MS = 3_000;
export const TELEMETRY_RECENT_LIMIT = 50;
export const TELEMETRY_HEARTBEAT_INTERVAL_MS = 24 * 60 * 60 * 1000;

export class TelemetryValidationError extends Error {
  readonly reason: string;

  constructor(reason: string) {
    super(`telemetry event rejected: ${reason}`);
    this.name = "TelemetryValidationError";
    this.reason = reason;
  }
}

export type TelemetryRecentEvent = {
  name: TelemetryEventName;
  properties: Record<string, TelemetryPropertyValue>;
  state: "queued" | "sent";
  at: string;
};

type QueuedEvent = TelemetryRecentEvent & { id: number };

export type TelemetryEmitter = {
  emit<K extends TelemetryEventName>(name: K, properties: TelemetryEventProperties[K]): boolean;
  flush(): Promise<void>;
  shutdown(): Promise<void>;
  dispose(): void;
  recent(): TelemetryRecentEvent[];
  clearQueue(): void;
};

export type TelemetryEmitterOptions = {
  isEnabled: () => boolean;
  sink?: TelemetrySink;
  strict?: boolean;
  log?: { debug(event: string, msg: string): void };
  flushIntervalMs?: number;
  batchSize?: number;
  sendTimeoutMs?: number;
  shutdownTimeoutMs?: number;
  recentLimit?: number;
  now?: () => Date;
  heartbeatIntervalMs?: number;
};

function defaultStrict(): boolean {
  return process.env.VITEST === "true" || process.env.NODE_ENV === "test";
}

export function createTelemetryEmitter(options: TelemetryEmitterOptions): TelemetryEmitter {
  const sink = options.sink ?? noopTelemetrySink;
  const strict = options.strict ?? defaultStrict();
  const log = options.log ?? { debug() {} };
  const flushIntervalMs = options.flushIntervalMs ?? TELEMETRY_FLUSH_INTERVAL_MS;
  const batchSize = options.batchSize ?? TELEMETRY_BATCH_SIZE;
  const sendTimeoutMs = options.sendTimeoutMs ?? TELEMETRY_SEND_TIMEOUT_MS;
  const shutdownTimeoutMs = options.shutdownTimeoutMs ?? TELEMETRY_SHUTDOWN_TIMEOUT_MS;
  const recentLimit = options.recentLimit ?? TELEMETRY_RECENT_LIMIT;
  const now = options.now ?? (() => new Date());

  const queue: QueuedEvent[] = [];
  const recent: QueuedEvent[] = [];
  let nextId = 1;
  let timer: ReturnType<typeof setInterval> | undefined;
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  let chain: Promise<void> = Promise.resolve();
  let closed = false;
  let shutdownPromise: Promise<void> | undefined;
  let activeSend: AbortController | undefined;

  function debug(event: string, msg: string): void {
    try {
      log.debug(event, msg);
    } catch {
      /* telemetry logging never escapes */
    }
  }

  function enabled(): boolean {
    try {
      return options.isEnabled();
    } catch {
      return false;
    }
  }

  function disarm(): void {
    if (timer === undefined) return;
    clearInterval(timer);
    timer = undefined;
  }

  function stopHeartbeat(): void {
    if (heartbeatTimer === undefined) return;
    clearInterval(heartbeatTimer);
    heartbeatTimer = undefined;
  }

  function arm(): void {
    if (timer !== undefined || closed) return;
    timer = setInterval(() => {
      void flush();
    }, flushIntervalMs);
    timer.unref?.();
  }

  function remember(event: QueuedEvent): void {
    recent.push(event);
    while (recent.length > recentLimit) recent.shift();
  }

  function forget(events: readonly QueuedEvent[]): void {
    const ids = new Set(events.map((event) => event.id));
    for (let index = recent.length - 1; index >= 0; index -= 1) {
      const item = recent[index];
      if (item && ids.has(item.id) && item.state === "queued") recent.splice(index, 1);
    }
  }

  function dropAllQueued(): void {
    activeSend?.abort();
    const dropped = queue.splice(0, queue.length);
    forget(dropped);
    disarm();
  }

  function toRecord(event: QueuedEvent): TelemetryEventRecord {
    return { name: event.name, properties: { ...event.properties } };
  }

  async function sendBatch(batch: readonly QueuedEvent[]): Promise<void> {
    const controller = new AbortController();
    activeSend = controller;
    let timerHandle: ReturnType<typeof setTimeout> | undefined;
    const sendPromise = sink.send(batch.map(toRecord), controller.signal);
    void sendPromise.catch(() => {});
    try {
      await Promise.race([
        sendPromise,
        new Promise<never>((_resolve, reject) => {
          timerHandle = setTimeout(() => reject(new Error("telemetry send timeout")), sendTimeoutMs);
          timerHandle.unref?.();
        }),
      ]);
      for (const event of batch) event.state = "sent";
    } catch {
      forget(batch);
      debug("telemetry.send_failed", "telemetry send dropped");
    } finally {
      if (timerHandle !== undefined) clearTimeout(timerHandle);
      if (activeSend === controller) activeSend = undefined;
      controller.abort();
    }
  }

  async function doFlush(): Promise<void> {
    if (!enabled()) {
      dropAllQueued();
      return;
    }
    if (queue.length === 0) return;
    const batch = queue.splice(0, queue.length);
    if (!enabled()) {
      forget(batch);
      disarm();
      return;
    }
    await sendBatch(batch);
    if (queue.length === 0) disarm();
  }

  function flush(): Promise<void> {
    const run = chain.then(() => doFlush());
    chain = run.then(() => undefined, () => undefined);
    return run;
  }

  function clearQueue(): void {
    dropAllQueued();
  }

  function emit<K extends TelemetryEventName>(name: K, properties: TelemetryEventProperties[K]): boolean {
    try {
      if (closed || !enabled()) return false;
      const validated = validateTelemetryEvent(name, properties);
      if (!validated.ok) {
        debug("telemetry.invalid", "telemetry event dropped");
        if (strict) throw new TelemetryValidationError(validated.reason);
        return false;
      }
      const event: QueuedEvent = {
        id: nextId,
        name: validated.name,
        properties: validated.properties,
        state: "queued",
        at: now().toISOString(),
      };
      nextId += 1;
      queue.push(event);
      remember(event);
      arm();
      if (queue.length >= batchSize) void flush();
      return true;
    } catch (error) {
      if (strict && error instanceof TelemetryValidationError) throw error;
      debug("telemetry.emit_failed", "telemetry event dropped");
      return false;
    }
  }

  function shutdown(): Promise<void> {
    if (shutdownPromise) return shutdownPromise;
    closed = true;
    disarm();
    stopHeartbeat();
    shutdownPromise = (async () => {
      let timerHandle: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          flush(),
          new Promise<void>((resolve) => {
            timerHandle = setTimeout(resolve, shutdownTimeoutMs);
            timerHandle.unref?.();
          }),
        ]);
      } catch {
        debug("telemetry.shutdown_failed", "telemetry shutdown flush dropped");
      } finally {
        if (timerHandle !== undefined) clearTimeout(timerHandle);
        dropAllQueued();
      }
    })();
    return shutdownPromise;
  }

  function dispose(): void {
    closed = true;
    disarm();
    stopHeartbeat();
    dropAllQueued();
  }

  const heartbeatIntervalMs = options.heartbeatIntervalMs;
  if (heartbeatIntervalMs !== undefined && heartbeatIntervalMs > 0) {
    emit("heartbeat", {});
    heartbeatTimer = setInterval(() => {
      emit("heartbeat", {});
    }, heartbeatIntervalMs);
    heartbeatTimer.unref?.();
  }

  return {
    emit,
    flush,
    shutdown,
    dispose,
    recent() {
      return recent.map((event) => ({
        name: event.name,
        properties: { ...event.properties },
        state: event.state,
        at: event.at,
      }));
    },
    clearQueue,
  };
}

let installed: TelemetryEmitter | undefined;

const disabledEmitter: TelemetryEmitter = {
  emit() {
    return false;
  },
  async flush() {},
  async shutdown() {},
  dispose() {},
  recent() {
    return [];
  },
  clearQueue() {},
};

export function installHostTelemetry(emitter: TelemetryEmitter): void {
  installed = emitter;
}

export function uninstallHostTelemetry(emitter: TelemetryEmitter): void {
  if (installed === emitter) installed = undefined;
}

export function getHostTelemetry(): TelemetryEmitter {
  return installed ?? disabledEmitter;
}
