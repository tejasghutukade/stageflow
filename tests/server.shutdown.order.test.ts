import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import type { Logger } from "../src/logging/logger.js";
import {
  HOST_EXIT,
  ShutdownController,
  type DrainableHost,
} from "../src/server/shutdown.js";
import {
  shutdownHostTelemetry,
  TELEMETRY_SHUTDOWN_TIMEOUT_MS,
  type TelemetryEmitter,
} from "../src/telemetry/emitter.js";

const servers: Server[] = [];
let hostAbort: () => void = () => {};

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }
});

async function listen(): Promise<Server> {
  const server = createServer((_req, res) => {
    res.writeHead(200);
    res.end("ok");
  });
  await new Promise<void>((resolve, reject) => {
    server.listen(0, "127.0.0.1", () => resolve());
    server.on("error", reject);
  });
  servers.push(server);
  return server;
}

function hostWith(order: string[], overrides: Partial<DrainableHost> = {}): DrainableHost {
  return {
    stopAcceptingWork() {
      order.push("stop");
    },
    async drainActiveStages() {
      order.push("drain");
      return { forced: false };
    },
    async closeStore() {
      order.push("store");
    },
    ...overrides,
  };
}

describe("shutdown drain order", () => {
  it("logs one host.shutdown.phase line per phase, in order, with a duration", async () => {
    const server = await listen();
    const lines: Array<{ event: string; fields: Record<string, unknown> }> = [];
    const record = (event: string, _message: string, fields?: Record<string, unknown>) => {
      lines.push({ event, fields: fields ?? {} });
    };
    const logger = { info: record, warn: record, error: record, debug: record } as unknown as Logger;
    const controller = new ShutdownController({
      server,
      host: hostWith([], {
        abortWaits: () => undefined,
        drainEvals: async () => ({ forced: false }),
        closeMcp: async () => undefined,
      }),
      graceMs: 2000,
      installSignals: false,
      logger,
      beforeStoreClose: async () => undefined,
    });
    await controller.beginDrain();
    const phases = lines.filter((l) => l.event === "host.shutdown.phase");
    expect(phases.map((l) => l.fields.phase)).toEqual([
      "abort_waits",
      "stage_drain",
      "eval_drain",
      "telemetry_flush",
      "mcp_close",
      "store_close",
    ]);
    for (const l of phases) expect(typeof l.fields.duration_ms).toBe("number");
    expect(lines.map((l) => l.event).at(-1)).toBe("host.shutdown.drain_complete");
  });

  it("runs stop, drain, store close, then the telemetry flush, and the flush waits for the drain", async () => {
    const server = await listen();
    const order: string[] = [];
    let releaseDrain!: () => void;
    const drainGate = new Promise<void>((resolve) => {
      releaseDrain = resolve;
    });
    const controller = new ShutdownController({
      server,
      host: hostWith(order, {
        async drainActiveStages() {
          order.push("drain_start");
          await drainGate;
          order.push("drain_end");
          return { forced: false };
        },
      }),
      graceMs: 2000,
      installSignals: false,
      beforeStoreClose: async () => {
        order.push("flush");
      },
    });
    const drained = controller.beginDrain();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(order).toEqual(["stop", "drain_start"]);
    releaseDrain();
    const outcome = await drained;
    expect(order).toEqual(["stop", "drain_start", "drain_end", "flush", "store"]);
    expect(outcome).toEqual({ exitCode: HOST_EXIT.CLEAN, forced: false, escalated: false });
  });

  it("aborts MCP waits first, then drains stages, evals, flushes, closes MCP and the store", async () => {
    const server = await listen();
    const order: string[] = [];
    let pendingReplied = false;
    const pendingWait = new Promise<void>((resolve) => {
      hostAbort = () => {
        order.push("abort_waits");
        setTimeout(() => {
          pendingReplied = true;
          order.push("wait_replied");
          resolve();
        }, 0);
      };
    });
    const controller = new ShutdownController({
      server,
      host: hostWith(order, {
        abortWaits: () => hostAbort(),
        async drainEvals() {
          order.push("drain_evals");
          return { forced: false };
        },
        async closeMcp() {
          order.push("close_mcp");
        },
      }),
      graceMs: 2000,
      installSignals: false,
      beforeStoreClose: async () => {
        order.push("flush");
      },
    });
    const outcome = await controller.beginDrain();
    await pendingWait;
    expect(pendingReplied).toBe(true);
    expect(order).toEqual(["abort_waits", "wait_replied", "stop", "drain", "drain_evals", "flush", "close_mcp", "store"]);
    expect(outcome).toEqual({ exitCode: HOST_EXIT.CLEAN, forced: false, escalated: false });
  });

  it("an eval drain that is forced makes the exit code 5", async () => {
    const server = await listen();
    const controller = new ShutdownController({
      server,
      host: hostWith([], { drainEvals: async () => ({ forced: true }) }),
      graceMs: 400,
      installSignals: false,
    });
    const outcome = await controller.beginDrain();
    expect(outcome).toEqual({ exitCode: HOST_EXIT.FORCED, forced: true, escalated: false });
  });

  it("keeps ignoring repeated SIGTERM and SIGINT after the drain finished", async () => {
    const server = await listen();
    const before = { term: process.listeners("SIGTERM"), int: process.listeners("SIGINT") };
    const controller = new ShutdownController({
      server,
      host: hostWith([]),
      graceMs: 400,
    });
    controller.install();
    try {
      const outcome = await controller.beginDrain();
      expect(outcome.exitCode).toBe(HOST_EXIT.CLEAN);
      expect(process.listenerCount("SIGTERM")).toBeGreaterThan(before.term.length);
      expect(process.listenerCount("SIGINT")).toBeGreaterThan(before.int.length);
      expect(() => {
        process.emit("SIGTERM", "SIGTERM");
        process.emit("SIGINT", "SIGINT");
      }).not.toThrow();
      controller.uninstall();
      expect(process.listenerCount("SIGTERM")).toBe(before.term.length);
      expect(process.listenerCount("SIGINT")).toBe(before.int.length);
    } finally {
      for (const name of ["SIGTERM", "SIGINT"] as const) {
        for (const l of process.listeners(name)) {
          if (!(name === "SIGTERM" ? before.term : before.int).includes(l)) process.off(name, l);
        }
      }
    }
  });

  it("a flush and an MCP close that never settle are cut off at the grace deadline and the store still closes", async () => {
    const server = await listen();
    const order: string[] = [];
    const lines: Array<{ event: string; fields: Record<string, unknown> }> = [];
    const record = (event: string, _message: string, fields?: Record<string, unknown>) => {
      lines.push({ event, fields: fields ?? {} });
    };
    const logger = { info: record, warn: record, error: record, debug: record } as unknown as Logger;
    const never = () => new Promise<void>(() => undefined);
    const controller = new ShutdownController({
      server,
      host: hostWith(order, { closeMcp: never }),
      graceMs: 300,
      installSignals: false,
      logger,
      beforeStoreClose: never,
    });
    const started = Date.now();
    const outcome = await controller.beginDrain();
    expect(Date.now() - started).toBeLessThan(2000);
    expect(order).toEqual(["stop", "drain", "store"]);
    expect(outcome.exitCode).toBe(HOST_EXIT.CLEAN);
    expect(lines.filter((l) => l.event === "host.shutdown.phase_timeout").map((l) => l.fields.phase)).toEqual([
      "telemetry_flush",
      "mcp_close",
    ]);
  });

  it("a second signal cuts off an MCP close that never settles", async () => {
    const server = await listen();
    const order: string[] = [];
    let closeStarted!: () => void;
    const closing = new Promise<void>((resolve) => {
      closeStarted = resolve;
    });
    const controller = new ShutdownController({
      server,
      host: hostWith(order, {
        closeMcp: () => {
          closeStarted();
          return new Promise<void>(() => undefined);
        },
      }),
      graceMs: 60_000,
      installSignals: false,
    });
    const drained = controller.beginDrain();
    await closing;
    controller.notifySignal();
    const outcome = await drained;
    expect(order).toEqual(["stop", "drain", "store"]);
    expect(outcome.exitCode).toBe(HOST_EXIT.ESCALATED);
  }, 10_000);

  it("exit code is 5 for a forced drain and a flush failure does not change it", async () => {
    const server = await listen();
    const order: string[] = [];
    const controller = new ShutdownController({
      server,
      host: hostWith(order, {
        async drainActiveStages() {
          order.push("drain");
          return { forced: true };
        },
      }),
      graceMs: 400,
      installSignals: false,
      beforeStoreClose: async () => {
        order.push("flush");
        throw new Error("flush failed");
      },
    });
    const outcome = await controller.beginDrain();
    expect(outcome).toEqual({ exitCode: HOST_EXIT.FORCED, forced: true, escalated: false });
    expect(order).toEqual(["stop", "drain", "flush", "store"]);
  });

  it("exit code is 5 when the store close fails", async () => {
    const server = await listen();
    const controller = new ShutdownController({
      server,
      host: hostWith([], {
        async closeStore() {
          throw new Error("checkpoint failed");
        },
      }),
      graceMs: 400,
      installSignals: false,
    });
    const outcome = await controller.beginDrain();
    expect(outcome).toEqual({ exitCode: HOST_EXIT.FORCED, forced: true, escalated: false });
  });

  it("exit code is 6 after a second signal", async () => {
    const server = await listen();
    const controller = new ShutdownController({
      server,
      host: hostWith([], {
        async drainActiveStages(opts) {
          while (!opts.isEscalated?.()) {
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
          return { forced: true };
        },
      }),
      graceMs: 5000,
      installSignals: false,
    });
    const drained = controller.beginDrain();
    await new Promise((resolve) => setTimeout(resolve, 50));
    controller.notifySignal();
    const outcome = await drained;
    expect(outcome.exitCode).toBe(HOST_EXIT.ESCALATED);
    expect(outcome.escalated).toBe(true);
  });

  it("a flush that never settles returns within the telemetry shutdown bound", async () => {
    const never = new Promise<void>(() => undefined);
    const emitter = { shutdown: () => never } as unknown as TelemetryEmitter;
    const started = Date.now();
    await shutdownHostTelemetry(emitter);
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(TELEMETRY_SHUTDOWN_TIMEOUT_MS - 100);
    expect(elapsed).toBeLessThan(TELEMETRY_SHUTDOWN_TIMEOUT_MS + 1500);
  });
});
