import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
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
      afterStageDrain: async () => {
        order.push("flush");
      },
    });
    const drained = controller.beginDrain();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(order).toEqual(["stop", "drain_start"]);
    releaseDrain();
    const outcome = await drained;
    expect(order).toEqual(["stop", "drain_start", "drain_end", "store", "flush"]);
    expect(outcome).toEqual({ exitCode: HOST_EXIT.CLEAN, forced: false, escalated: false });
  });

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
      afterStageDrain: async () => {
        order.push("flush");
        throw new Error("flush failed");
      },
    });
    const outcome = await controller.beginDrain();
    expect(outcome).toEqual({ exitCode: HOST_EXIT.FORCED, forced: true, escalated: false });
    expect(order.at(-1)).toBe("flush");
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
