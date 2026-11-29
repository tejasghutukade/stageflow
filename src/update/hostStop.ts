import type { Server } from "node:http";
import type { RunStore } from "../runstore/port.js";
import { shutdownHostTelemetry, type TelemetryEmitter } from "../telemetry/emitter.js";
import type { UpdateService } from "./updateService.js";

export async function closeHostForUpdate(input: {
  shutdown: { uninstall(): void };
  server: Server;
  store?: RunStore;
  telemetry: TelemetryEmitter;
  dispose?: () => void;
}): Promise<void> {
  try {
    input.shutdown.uninstall();
  } catch {
    // signals must not keep the old host alive
  }
  await new Promise<void>((resolve) => {
    input.server.close(() => resolve());
    try { input.server.closeIdleConnections(); } catch { /* already closing */ }
    try { input.server.closeAllConnections(); } catch { /* already closing */ }
  });
  try {
    await input.store?.close();
  } catch {
    // a stuck store must not skip telemetry or the lock release
  }
  try {
    await shutdownHostTelemetry(input.telemetry);
  } catch {
    // telemetry must not change the hand-off
  }
  try {
    input.dispose?.();
  } catch {
    // the check timer must not keep the process up
  }
}

export function bindUpdateHandoff(input: {
  updateService: UpdateService | undefined;
  url: string;
  shutdown: { uninstall(): void };
  server: Server;
  store?: RunStore;
  telemetry: TelemetryEmitter;
}): void {
  const service = input.updateService;
  if (service === undefined) return;
  service.setHostUrl(input.url);
  service.bindHostStop(() => closeHostForUpdate({
    shutdown: input.shutdown,
    server: input.server,
    ...(input.store ? { store: input.store } : {}),
    telemetry: input.telemetry,
    dispose: () => service.dispose(),
  }));
}
