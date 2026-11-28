import type { TelemetryConsentService } from "./consent.js";
import { logger as rootLogger, type Logger } from "../logging/logger.js";
import {
  validate,
  type TelemetryEventName,
  type TelemetryEventProperties,
  type TelemetryPrimitive,
} from "./registry.js";
import { noopTelemetrySink, type TelemetryBatch, type TelemetrySink } from "./sink.js";

export const TELEMETRY_FLUSH_INTERVAL_MS = 60_000;
export const TELEMETRY_BATCH_SIZE = 20;
export const TELEMETRY_SEND_TIMEOUT_MS = 3_000;
export const TELEMETRY_RECENT_LIMIT = 50;

export type TelemetryRecentStatus = "queued" | "sent" | "dropped";

export type TelemetryRecentEvent = {
  name: string;
  properties: Record<string, TelemetryPrimitive>;
  at: string;
  status: TelemetryRecentStatus;
};

export class TelemetryEventError extends Error {
  readonly code = "TELEMETRY_EVENT_INVALID" as const;

  constructor(message: string) {
    super(message);
    this.name = "TelemetryEventError";
  }
}

export type TelemetryEmitter = {
  emitTelemetryEvent(name: string, properties: Record<string, unknown>): void;
  flush(): Promise<void>;
  shutdown(): Promise<void>;
  settled(): Promise<void>;
  recentEvents(): TelemetryRecentEvent[];
};

export type TelemetryEmitterOptions = {
  consent: TelemetryConsentService;
  sink?: TelemetrySink;
  strict?: boolean;
  logger?: Pick<Logger, "debug">;
  flushIntervalMs?: number;
  batchSize?: number;
  sendTimeoutMs?: number;
  now?: () => Date;
};

type QueuedEvent = {
  id: number;
  name: string;
  properties: Record<string, TelemetryPrimitive>;
  timestamp: string;
};

type RecentEvent = TelemetryRecentEvent & { id: number };

export function createTelemetryEmitter(options: TelemetryEmitterOptions): TelemetryEmitter {
  const sink = options.sink ?? noopTelemetrySink;
  const strict = options.strict === true;
  const log = options.logger ?? rootLogger.child({ component: "telemetry" });
  const flushIntervalMs = options.flushIntervalMs ?? TELEMETRY_FLUSH_INTERVAL_MS;
  const batchSize = options.batchSize ?? TELEMETRY_BATCH_SIZE;
  const sendTimeoutMs = options.sendTimeoutMs ?? TELEMETRY_SEND_TIMEOUT_MS;
  const now = options.now ?? (() => new Date());
  const queue: QueuedEvent[] = [];
  const recent: RecentEvent[] = [];
  let nextId = 1;
  let generation = 0;
  let closed = false;
  let chain: Promise<void> = Promise.resolve();
  let shutdownPromise: Promise<void> | undefined;
  let self: TelemetryEmitter | undefined;

  const setEnabled = options.consent.setEnabled.bind(options.consent);
  options.consent.setEnabled = (enabled, promptedVersion) => {
    const state = setEnabled(enabled, promptedVersion);
    if (!state.enabled) clearPending();
    return state;
  };

  const timer = setInterval(() => {
    if (!closed) enqueue(true);
  }, flushIntervalMs);
  if (typeof timer.unref === "function") timer.unref();

  function clearPending(): void {
    generation += 1;
    queue.length = 0;
    recent.length = 0;
  }

  function enabled(): boolean {
    try {
      return options.consent.isTelemetryEnabled();
    } catch {
      log.debug("telemetry.consent_failed", "telemetry consent could not be read");
      return false;
    }
  }

  function remember(event: QueuedEvent): void {
    recent.unshift({
      id: event.id,
      name: event.name,
      properties: { ...event.properties },
      at: event.timestamp,
      status: "queued",
    });
    if (recent.length > TELEMETRY_RECENT_LIMIT) recent.length = TELEMETRY_RECENT_LIMIT;
  }

  function mark(ids: readonly number[], status: TelemetryRecentStatus, seen: number): void {
    if (seen !== generation) return;
    const wanted = new Set(ids);
    for (const event of recent) {
      if (wanted.has(event.id)) event.status = status;
    }
  }

  function enqueue(all: boolean): void {
    chain = chain.then(() => drain(all)).catch(() => {
      log.debug("telemetry.flush_failed", "telemetry flush failed");
    });
  }

  async function sendBatch(batch: QueuedEvent[], seen: number): Promise<void> {
    const controller = new AbortController();
    let timerId: ReturnType<typeof setTimeout> | undefined;
    let finishTimeout: (value: "timeout") => void = () => {};
    const timeout = new Promise<"timeout">((resolve) => {
      finishTimeout = resolve;
      timerId = setTimeout(() => {
        controller.abort();
        resolve("timeout");
      }, sendTimeoutMs);
      if (typeof timerId.unref === "function") timerId.unref();
    });
    let installId: string;
    try {
      installId = options.consent.getState().installId;
    } catch {
      mark(batch.map((event) => event.id), "dropped", seen);
      if (timerId !== undefined) clearTimeout(timerId);
      finishTimeout("timeout");
      log.debug("telemetry.consent_failed", "telemetry consent could not be read");
      return;
    }
    const payload: TelemetryBatch = {
      installId,
      events: batch.map((event) => ({
        name: event.name,
        properties: { ...event.properties },
        timestamp: event.timestamp,
      })),
    };
    const sendPromise = Promise.resolve()
      .then(() => sink.send(payload, controller.signal))
      .then(
        () => "ok" as const,
        () => "fail" as const,
      );
    const outcome = await Promise.race([sendPromise, timeout]);
    if (timerId !== undefined) clearTimeout(timerId);
    finishTimeout("timeout");
    if (outcome === "ok") {
      mark(batch.map((event) => event.id), "sent", seen);
      return;
    }
    mark(batch.map((event) => event.id), "dropped", seen);
    log.debug("telemetry.send_failed", "telemetry batch dropped", { events: batch.length });
  }

  async function drain(all: boolean): Promise<void> {
    for (;;) {
      if (!enabled()) {
        const seen = generation;
        const leftover = queue.splice(0, queue.length);
        mark(leftover.map((event) => event.id), "dropped", seen);
        return;
      }
      if (queue.length === 0) return;
      if (!all && queue.length < batchSize) return;
      const seen = generation;
      const batch = queue.splice(0, batchSize);
      if (seen !== generation || !enabled()) {
        mark(batch.map((event) => event.id), "dropped", seen);
        return;
      }
      await sendBatch(batch, seen);
      if (!all) return;
    }
  }

  async function doShutdown(): Promise<void> {
    closed = true;
    clearInterval(timer);
    enqueue(true);
    await chain;
    if (hostEmitter === self) hostEmitter = undefined;
  }

  const emitter: TelemetryEmitter = {
    emitTelemetryEvent(name, properties) {
      if (closed || !enabled()) return;
      const result = validate(name, properties);
      if (!result.ok) {
        log.debug("telemetry.event_invalid", result.error);
        if (strict) throw new TelemetryEventError(result.error);
        return;
      }
      const event: QueuedEvent = {
        id: nextId,
        name: result.event,
        properties: result.properties,
        timestamp: now().toISOString(),
      };
      nextId += 1;
      queue.push(event);
      remember(event);
      if (queue.length >= batchSize) enqueue(false);
    },
    flush() {
      enqueue(true);
      return chain;
    },
    shutdown() {
      shutdownPromise ??= doShutdown();
      return shutdownPromise;
    },
    settled() {
      return chain;
    },
    recentEvents() {
      return recent.map((event) => ({
        name: event.name,
        properties: { ...event.properties },
        at: event.at,
        status: event.status,
      }));
    },
  };
  self = emitter;
  return emitter;
}

let hostEmitter: TelemetryEmitter | undefined;

export function bindHostTelemetryEmitter(emitter: TelemetryEmitter | undefined): void {
  hostEmitter = emitter;
}

export function getTelemetryEmitter(): TelemetryEmitter | undefined {
  return hostEmitter;
}

export function emitTelemetryEvent<N extends TelemetryEventName>(
  name: N,
  properties: TelemetryEventProperties[N],
): void {
  try {
    hostEmitter?.emitTelemetryEvent(name, properties);
  } catch {
    return;
  }
}
