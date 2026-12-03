import { Effect } from "effect";
import { runEffect } from "../effect/runEffect.js";
import {
  validateTelemetryEvent,
  type TelemetryEventName,
  type TelemetryEventProperties,
  type TelemetryPropertyValue,
} from "./registry.js";
import { noopTelemetrySink, type TelemetryEventRecord, type TelemetrySink } from "./sink.js";

export const TELEMETRY_FLUSH_INTERVAL_MS = 60_000;
export const TELEMETRY_BATCH_SIZE = 20;
export const TELEMETRY_MAX_BATCH_EVENTS = 100;
export const TELEMETRY_MAX_QUEUE_EVENTS = 1_000;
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

type QueuedEvent = TelemetryRecentEvent & { id: number; decision: string | null };

export type TelemetryConsentSnapshot = {
  enabled: boolean;
  decision: string | null;
};

export type TelemetryEmitter = {
  emit<K extends TelemetryEventName>(name: K, properties: TelemetryEventProperties[K]): boolean;
  flush(): Promise<void>;
  shutdown(): Promise<void>;
  dispose(): void;
  recent(): TelemetryRecentEvent[];
  clearQueue(): void;
};

export type TelemetryEmitterOptions = {
  consentState: () => TelemetryConsentSnapshot;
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
  let inflightDecision: string | null | undefined;

  function debug(event: string, msg: string): void {
    try {
      log.debug(event, msg);
    } catch {
      /* telemetry logging never escapes */
    }
  }

  function readConsent(): TelemetryConsentSnapshot {
    try {
      const state = options.consentState();
      return {
        enabled: state.enabled === true,
        decision: typeof state.decision === "string" ? state.decision : null,
      };
    } catch {
      return { enabled: false, decision: null };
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

  function dropStale(decision: string | null): void {
    if (inflightDecision !== undefined && inflightDecision !== decision) activeSend?.abort();
    const dropped: QueuedEvent[] = [];
    for (let index = queue.length - 1; index >= 0; index -= 1) {
      const event = queue[index];
      if (event && event.decision !== decision) {
        dropped.push(event);
        queue.splice(index, 1);
      }
    }
    forget(dropped);
  }

  function enqueue(event: QueuedEvent): void {
    queue.push(event);
    while (queue.length > TELEMETRY_MAX_QUEUE_EVENTS) {
      const oldest = queue.shift();
      if (oldest) forget([oldest]);
    }
  }

  function toRecord(event: QueuedEvent): TelemetryEventRecord {
    return { name: event.name, properties: { ...event.properties } };
  }

  async function sendBatch(batch: readonly QueuedEvent[], decision: string | null): Promise<void> {
    const controller = new AbortController();
    activeSend = controller;
    inflightDecision = decision;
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
      if (controller.signal.aborted) {
        forget(batch);
        debug("telemetry.send_failed", "telemetry send dropped");
        return;
      }
      for (const event of batch) event.state = "sent";
    } catch {
      forget(batch);
      debug("telemetry.send_failed", "telemetry send dropped");
    } finally {
      if (timerHandle !== undefined) clearTimeout(timerHandle);
      if (activeSend === controller) {
        activeSend = undefined;
        inflightDecision = undefined;
      }
      controller.abort();
    }
  }

  async function doFlush(): Promise<void> {
    while (true) {
      const state = readConsent();
      if (!state.enabled) {
        dropAllQueued();
        return;
      }
      dropStale(state.decision);
      if (queue.length === 0) {
        disarm();
        return;
      }
      const batch = queue.splice(0, Math.min(queue.length, TELEMETRY_MAX_BATCH_EVENTS));
      await sendBatch(batch, state.decision);
    }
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
      if (closed) return false;
      const state = readConsent();
      if (!state.enabled) {
        dropAllQueued();
        return false;
      }
      dropStale(state.decision);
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
        decision: state.decision,
      };
      nextId += 1;
      enqueue(event);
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
    shutdownPromise = runEffect(Effect.scoped(Effect.gen(function* () {
      yield* Effect.acquireRelease(
        Effect.sync(() => queue),
        () => Effect.sync(() => {
          dropAllQueued();
        }),
      );
      yield* Effect.raceFirst(
        Effect.tryPromise({
          try: () => flush(),
          catch: () => new Error("telemetry shutdown flush dropped"),
        }).pipe(Effect.catch(() => Effect.sync(() => {
          debug("telemetry.shutdown_failed", "telemetry shutdown flush dropped");
        }))),
        boundedSleep(shutdownTimeoutMs),
      );
    })));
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

function boundedSleep(timeoutMs: number): Effect.Effect<void> {
  return Effect.callback((resume) => {
    const timer = setTimeout(() => resume(Effect.void), timeoutMs);
    timer.unref?.();
    return Effect.sync(() => {
      clearTimeout(timer);
    });
  });
}

/** Flush, then uninstall. Never waits longer than `TELEMETRY_SHUTDOWN_TIMEOUT_MS`. */
export function shutdownHostTelemetry(emitter: TelemetryEmitter): Promise<void> {
  return runEffect(Effect.scoped(Effect.gen(function* () {
    yield* Effect.acquireRelease(
      Effect.sync(() => emitter),
      () => Effect.sync(() => {
        uninstallHostTelemetry(emitter);
      }),
    );
    yield* Effect.raceFirst(
      Effect.tryPromise({
        try: () => emitter.shutdown(),
        catch: () => new Error("telemetry shutdown flush dropped"),
      }).pipe(Effect.ignore),
      boundedSleep(TELEMETRY_SHUTDOWN_TIMEOUT_MS),
    );
  }))).then(
    () => undefined,
    () => undefined,
  );
}

export function getHostTelemetry(): TelemetryEmitter {
  return installed ?? disabledEmitter;
}
