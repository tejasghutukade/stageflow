import { Effect } from "effect";
import { runEffect } from "../effect/runEffect.js";
import type { StagePort } from "../agent/port.js";
import type { StageBrowserSupport } from "../browser/browserHost.js";
import type { ProviderAuthContext } from "../agent/providerAuth.js";
import type { RunStoreKind } from "../runstore/createStore.js";
import type { RunStore } from "../runstore/port.js";
import type { RunChangeBus } from "../runtime/runChangeBus.js";
import {
  bootstrapStageflowHost,
  type StageflowHostOptions,
} from "./bootstrap.js";
import type { AllowedHosts } from "./allowedHosts.js";
import { resolveAllowedHosts } from "./allowedHosts.js";
import type { ControlTokens } from "./controlToken.js";
import { loadControlTokens } from "./controlToken.js";
import {
  createHttpHost,
  DEFAULT_PORT,
  type HttpHostEnvelope,
  type HttpHostRouteContext,
} from "./createHttpHost.js";
import { createOperatorRoutes, type OperatorRoutes } from "./http.js";
import { bindUpdateHandoff } from "../update/hostStop.js";
import { shutdownHostTelemetry, uninstallHostTelemetry } from "../telemetry/emitter.js";
import {
  installShutdownController,
  makeDrainableHostFromOptional,
  type ShutdownController,
} from "./shutdown.js";

function hostMcpCall<A>(run: () => Promise<A>): Promise<A> {
  return runEffect(
    Effect.tryPromise({
      try: run,
      catch: (cause): Error =>
        cause instanceof Error ? cause : new Error(String(cause)),
    }),
  );
}

export type McpServerOptions = {
  agent: StagePort;
  cwd?: string;
  agentDir?: string;
  rootDir?: string;
  store?: RunStore;
  storeKind?: RunStoreKind;
  port?: number;
  host?: string;
  maxConcurrent?: number;
  providerAuthContext?: ProviderAuthContext;
  mcpStateless?: boolean;
  runChangeBus?: RunChangeBus;
  allowedHosts?: AllowedHosts;
  controlTokens?: ControlTokens;
  requestTimeoutMs?: number;
  maxConnections?: number;
  browser?: StageBrowserSupport;
  /** Test seam: the one-archive-at-a-time slot. Omit it in production. */
  archiveSlot?: import("./archiveRoutes.js").ArchiveSlot;
  /** Delivery target for product telemetry. Tests pass a fake. */
  telemetrySink?: import("../telemetry/sink.js").TelemetrySink;
  updateFetch?: typeof fetch;
  updateNow?: () => number;
  updateProbe?: () => import("../update/types.js").InstallDescriptor;
  updateService?: import("../update/updateService.js").UpdateService;
  updateSkipSchedule?: boolean;
  updateLaunch?: import("../update/launchSpec.js").UpdateLaunchSpec;
  updateExecutor?: import("../update/executor.js").UpdateExecutor;
  updateDrain?: import("../update/runManagerDrain.js").UpdateDrain;
  updateDrainDeadlineMs?: number;
};

export async function startMcpServer(
  options: McpServerOptions,
): Promise<HttpHostEnvelope & { shutdown: ShutdownController }> {
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? DEFAULT_PORT;
  const boot = await hostMcpCall(() => bootstrapStageflowHost({
    ...(options as StageflowHostOptions),
    listen: { host, port },
    ...(options.updateFetch ? { updateFetch: options.updateFetch } : {}),
    ...(options.updateNow ? { updateNow: options.updateNow } : {}),
    ...(options.updateProbe ? { updateProbe: options.updateProbe } : {}),
    ...(options.updateService ? { updateService: options.updateService } : {}),
    ...(options.updateSkipSchedule ? { updateSkipSchedule: true } : {}),
    ...(options.updateLaunch ? { updateLaunch: options.updateLaunch } : {}),
    ...(options.updateExecutor ? { updateExecutor: options.updateExecutor } : {}),
    ...(options.updateDrain ? { updateDrain: options.updateDrain } : {}),
    ...(options.updateDrainDeadlineMs !== undefined ? { updateDrainDeadlineMs: options.updateDrainDeadlineMs } : {}),
  }));
  try {
    return await hostMcpCall(() => launchMcpServer(boot, options, host, port));
  } catch (error) {
    void boot.runtime?.dispose();
    boot.updateService?.dispose();
    boot.telemetry.dispose();
    uninstallHostTelemetry(boot.telemetry);
    throw error;
  }
}

async function launchMcpServer(
  boot: Awaited<ReturnType<typeof bootstrapStageflowHost>>,
  options: McpServerOptions,
  host: string,
  port: number,
): Promise<HttpHostEnvelope & { shutdown: ShutdownController }> {
  const { cwd, agentDir, rootDir } = boot;
  const providerAuthContext = boot.providerAuthContext;
  const allowedHosts = options.allowedHosts ?? resolveAllowedHosts();
  const controlTokens = options.controlTokens ?? loadControlTokens();

  let shutdown: ShutdownController | undefined;
  const routes: OperatorRoutes | ((ctx: HttpHostRouteContext) => Promise<boolean>) =
    boot.serveBlocked !== undefined ||
    boot.manager === undefined ||
    boot.store === undefined
      ? async () => false
      : await createOperatorRoutes({
          hostOwner: boot.hostOwner,
          manager: boot.manager,
          store: boot.store,
          cwd,
          agentDir,
          rootDir,
          providerAuthContext,
          allowedHosts,
          controlTokens,
          ...(options.archiveSlot ? { archiveSlot: options.archiveSlot } : {}),
          getShutdown: () => shutdown,
          ...(boot.agentHost ? { agentHost: boot.agentHost } : {}),
          ...(boot.timers ? { timers: boot.timers } : {}),
          ...(boot.functionService ? { functionService: boot.functionService } : {}),
          ...(boot.functionInvoker ? { functionInvoker: boot.functionInvoker } : {}),
          ...(boot.catalogDefinitions ? { catalogDefinitions: boot.catalogDefinitions } : {}),
          artifacts: boot.artifacts,
          cardRate: boot.cardRate,
          workspaceCatalogState: boot.workspaceCatalogState,
          ...(boot.evalRunManager ? { evalRunManager: boot.evalRunManager } : {}),
          ...(boot.evalServices ? { evalServices: boot.evalServices } : {}),
          ...(boot.channels ? { channels: boot.channels } : {}),
          ...(boot.secretSource ? { secretSource: boot.secretSource } : {}),
          ...(boot.secrets ? { secrets: boot.secrets } : {}),
          ...(boot.inboundEvents ? { inboundEvents: boot.inboundEvents } : {}),
          ...(boot.memories ? { memories: boot.memories } : {}),
          ...(boot.updateService ? { updateService: boot.updateService } : {}),
          modelAccess: boot.modelAccess,
          modelCatalog: boot.modelCatalog,
          agentAuthorChat: boot.agentAuthorChat,
          guideChat: boot.guideChat,
          workshopPin: boot.workshopPin,
        });
  const envelope = await hostMcpCall(() => createHttpHost({
    boot,
    host,
    port,
    allowedHosts,
    controlTokens,
    requestTimeoutMs: options.requestTimeoutMs,
    maxConnections: options.maxConnections,
    routes,
    ...(boot.boundPort !== undefined ? { bound: boot.boundPort } : {}),
  }));
  boot.setEvalCallbackBase?.(envelope.url);
  shutdown = installShutdownController({
    server: envelope.server,
    host: makeDrainableHostFromOptional(envelope.manager, envelope.store, boot.runtime, envelope.shutdownHooks),
    beforeStoreClose: () => shutdownHostTelemetry(boot.telemetry),
    afterStageDrain: async () => {
      await boot.runtime?.dispose();
    },
  });
  bindUpdateHandoff({
    updateService: boot.updateService,
    url: envelope.url,
    shutdown,
    server: envelope.server,
    ...(envelope.store ? { store: envelope.store } : {}),
    telemetry: boot.telemetry,
  });
  const closeServer = envelope.server.close.bind(envelope.server);
  envelope.server.close = ((callback?: (error?: Error) => void) => {
    closeServer((error) => {
      if (shutdown?.isDraining()) {
        callback?.(error);
        return;
      }
      void hostMcpCall(() => shutdownHostTelemetry(boot.telemetry)).finally(() =>
        callback?.(error),
      );
    });
  }) as typeof envelope.server.close;
  envelope.server.on("close", () => {
    shutdown?.uninstall();
    if (!shutdown?.isDraining()) {
      uninstallHostTelemetry(boot.telemetry);
      void boot.runtime?.dispose();
    }
    boot.updateService?.dispose();
    if ("dispose" in routes) void routes.dispose();
  });
  return { ...envelope, shutdown };
}

export { DEFAULT_PORT };
