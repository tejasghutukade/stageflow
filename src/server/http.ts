import { handleHostDataRoutes } from "./hostDataRoutes.js";
import { claimMcpSignInSettings, readMcpSignInSettings, type McpSignInSettings } from "../config/mcpSignInSettings.js";
import { handleRunReadRoutes } from "./runReadRoutes.js";
import { handleProjectRoutes } from "./projectRoutes.js";
import { handleRunControlRoutes } from "./runControlRoutes.js";
import { handleCatalogFileRoutes } from "./catalogFileRoutes.js";
import { handleCatalogAuthoringRoutes } from "./catalogAuthoringRoutes.js";
import { handleDraftRoutes } from "./draftRoutes.js";
import { handleWorkshopAutosaveRoutes } from "./workshopAutosaveRoutes.js";
import { handleWorkshopBuildRoutes } from "./workshopBuildRoutes.js";
import { handleWorkshopSessionRoutes } from "./workshopSessionRoutes.js";
import { handleWorkshopChatRoutes } from "./workshopChatRoutes.js";
import { handleModelRoutes } from "./modelRoutes.js";
import { handleSkillRoutes } from "./skillRoutes.js";
import { handleSettingsRoutes } from "./settingsRoutes.js";
import type { IncomingMessage, ServerResponse } from "node:http";
import { readFile, access } from "node:fs/promises";
import { createReadStream, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { StagePort } from "../agent/port.js";
import { type ProviderAuthContext } from "../agent/providerAuth.js";
import { handleProviderRoutes } from "./providerRoutes.js";
import { bindUpdateHandoff } from "../update/hostStop.js";
import { shutdownHostTelemetry, uninstallHostTelemetry } from "../telemetry/emitter.js";
import { handleProjectMcpRoutes } from "./projectMcpRoutes.js";
import type { ChannelService } from "../channels/service.js";
import type { EvalRunManager } from "../evals/manager.js";
import type { MemoryHost } from "../memory/host.js";
import { handleTriggerRoutes } from "./triggerRoutes.js";
import { handleCatalogChannelRoutes } from "./catalogChannelRoutes.js";
import { guideWriteRoot } from "../guide/writeRoot.js";
import { handleEvalRoutes } from "./evalRoutes.js";
import type { ModelAccess } from "../models/modelAccess.js";
import { createJudgePriceLoader } from "../evals/engine/promptfoo/judgeServices.js";
import { engineStatus as promptfooEngineStatus } from "../evals/engine/promptfoo/status.js";
import { applyLiveViewHeaders, createLiveViewRoutes, isLiveViewDialogPath, isLiveViewInputPath, isLiveViewPath, isLiveViewNavigatePath, isLiveViewReopenTabPath, type LiveViewRoutesOptions } from "./liveViewRoutes.js";
import { createDraftsHost } from "../drafts/drafts.js";
import { WorkshopChatSessionRegistry } from "../workshop/chatTurn.js";
import { InvalidWorkshopSessionIdError } from "../workshop/sessionStore.js";
import { InvalidWorkshopBuildIdError } from "../workshop/buildStore.js";
import { resolveAgentPort, type AgentPort } from "../operatorAgent/index.js";
import { catalogPathErrorBody, CatalogPathError } from "../config/catalogRelativePath.js";
import { sqliteConnectionFromStore, type RunStoreKind } from "../runstore/createStore.js";
import { BackupError, resolveBackupDownloadPath } from "../runstore/backup.js";
import { globalStageflowHome } from "../project/globalHome.js";
import type { RunStore } from "../runstore/port.js";
import type { RunManager } from "../runtime/runManager.js";
import type { RunChangeBus } from "../runtime/runChangeBus.js";
import type { StageBrowserSupport } from "../browser/browserHost.js";
import { handleEmailRoutes } from "./emailRoutes.js";
import { OwnerRoots } from "../agents/ownerRoots.js";
import { resolveOwnerFileRoot } from "../agents/requestRoot.js";
import { PublicWebChat } from "../agents/webChat/publicChat.js";
import type { ModelCatalog } from "../models/catalog.js";
import { createAgentHostContext, type AgentHostContext } from "../agents/hostContext.js";
import { createFunctionInvoker } from "../functions/invoke.js";
import { AgentScheduleSet, agentScheduleTickIntervalMsFromEnv } from "../agents/scheduleSource.js";
import { catalogAgentRoots, type AgentRootsSource } from "../agents/projectRoot.js";
import { createLocalTimerDriver } from "../timers/localTimerDriver.js";
import { noopTimerHandler, type HostTimers } from "../timers/hostTimers.js";
import { MemoryTimerStore } from "../timers/memoryTimerStore.js";
import type { ConversationBackend } from "../agents/sessions.js";
import { handleAgentAuthorRoutes } from "./agentAuthorRoutes.js";
import { handleGuideRoutes } from "./guideRoutes.js";
import { handleInternalAgentRoutes } from "./internalAgentRoutes.js";
import { handleAgentRoutes } from "./agentRoutes.js";
import { handleFunctionRoutes } from "./functionRoutes.js";
import { handleIdentityRoutes } from "./identityRoutes.js";
import { handleIdentitySetupRoutes } from "./identitySetupRoutes.js";
import { handleA2aRoutes } from "./a2aRoutes.js";
import { createArchiveSlot, type ArchiveSlot } from "./archiveRoutes.js";
import { resolveHostInfo } from "./hostInfo.js";
import type { HostProfileResolver } from "./hostProfile.js";
import { CapabilityDisabledError, capabilityDisabledBody, disabledRouteCapability, isCapabilityDisabledByHost, isCapabilityEnabled } from "./hostCapabilities.js";
import { CONSOLE_PORTS_ENV, consoleOriginsFor, htmlCardsReachable, readConsolePorts } from "./sandboxPolicy.js";
import { attachSandboxShutdown, startSandboxListener } from "./sandboxListener.js";
import { handleChannelRoutes } from "./channelRoutes.js";
import { handleTelemetryRoutes } from "./telemetryRoutes.js";
import { handleUpdateRoutes } from "./updateRoutes.js";
import { hostWorkRefusal } from "../runtime/hostWorkGate.js";

import { handleBrowserProfileRoutes } from "./browserProfileRoutes.js";
import { handleEvalInternalRoutes, isEvalInternalPath, type EvalServices } from "./evalInternalRoutes.js";
import { handleMemoryRoutes } from "./memoryRoutes.js";
import { handleArtifactRoutes } from "./artifactRoutes.js";
import { EmailTriggers } from "../email/triggers.js";
import { bootstrapStageflowHost, type StageflowHostBootstrap, type StageflowHostOptions } from "./bootstrap.js";
import { assertAllowedHttpAccess, isPublicChatApiPath, resolveAllowedHosts, type AllowedHosts } from "./allowedHosts.js";
import { enforceBearerAuth, loadControlTokens, requiredScopeFor, tokenAccessScope, type ControlTokens } from "./controlToken.js";
import { insufficientScopeBody, narrowerScope, runWithAccess, runWithoutAccess, scopeAllows } from "../owner/access.js";
import { createHttpHost, DEFAULT_PORT, json, type HttpHostEnvelope, type HttpHostRouteContext } from "./createHttpHost.js";
import { handleApiHealth, type HostActivity } from "./healthSurfaces.js";
import { installShutdownController, makeDrainableHostFromOptional, type ShutdownController } from "./shutdown.js";
import { logger as rootLogger } from "../logging/logger.js";
import { getRequestOwner, runWithOwner, runInHost, isConfinedOwner, runWithWorkshopRoots } from "../owner/context.js";
import { sameOwner, type OwnerScope } from "../owner/ownerScope.js";
import { runHiddenFrom, runNotFoundMessage } from "../owner/runOwner.js";
import { resolveRequestOwner } from "./requestOwner.js";
import { agentInboundOwnerKey, matchAgentInboundPath } from "../agents/communications/inboundPath.js";
import { requestAuthFromBearer, runWithRequestAuth } from "./requestAuthContext.js";
import type { AgentAuthorChat } from "../agents/authorChat.js";
import type { GuideChat } from "../guide/chat.js";
import type { WorkshopPinCoordinator } from "../workshop/workshopPin.js";

import { runsGetCall, readJsonBody, readBodyBytes, HttpBodyError, decodePathSegment } from "./routeSupport.js";

const auditLog = rootLogger.child({ component: "audit" });


/** A started operator console Host: the HTTP envelope, its shutdown controller and the bootstrap behind it. */
export type UiServerHandle = HttpHostEnvelope & {
  shutdown: ShutdownController;
  consoleLogin: StageflowHostBootstrap["consoleLogin"];
  boot: StageflowHostBootstrap;
};

export type UiServerOptions = {
  agent: StagePort;
  cwd?: string;
  agentDir?: string;
  rootDir?: string;
  store?: RunStore;
  storeKind?: RunStoreKind;
  port?: number;
  host?: string;
  uiDistDir?: string;
  maxConcurrent?: number;
  emailTriggerQueue?: ConstructorParameters<typeof EmailTriggers>[0]["queue"];
  providerAuthContext?: ProviderAuthContext;
  mcpStateless?: boolean;
  runChangeBus?: RunChangeBus;
  allowedHosts?: AllowedHosts;
  controlTokens?: ControlTokens;
  /** The embedder passed `controlTokens` (see `createHttpHost`). */
  controlTokensInjected?: boolean;
  browser?: StageBrowserSupport;
  /** Optional AgentPort. Workshop is the caller today; tests inject a fake. */
  workshopOperatorHost?: AgentPort;
  agentConversationBackend?: ConversationBackend;
  consumerAuthorization?: import("../identity/authorization.js").ConsumerAuthorization;
  consumerIdentity?: import("../identity/ownerIdentities.js").OwnerConsumerIdentities;
  /** Delivery target for product telemetry. Tests pass a fake. */
  telemetrySink?: import("../telemetry/sink.js").TelemetrySink;
  /** Test seam: inject a fake model catalog into Host bootstrap. */
  modelCatalog?: ModelCatalog;
  /** Host stores and model access an embedder supplies; see `StageflowHostOptions`. */
  runEvents?: StageflowHostOptions["runEvents"];
  revisions?: StageflowHostOptions["revisions"];
  timerStore?: StageflowHostOptions["timerStore"];
  inboundEvents?: StageflowHostOptions["inboundEvents"];
  emailTriggerStore?: StageflowHostOptions["emailTriggerStore"];
  artifactStore?: StageflowHostOptions["artifactStore"];
  agentStore?: StageflowHostOptions["agentStore"];
  agentRoots?: StageflowHostOptions["agentRoots"];
  defaultProjectRoot?: StageflowHostOptions["defaultProjectRoot"];
  fileChoice?: boolean;
  hostProfile?: HostProfileResolver;
  webChat?: StageflowHostOptions["webChat"];
  agentDefinitions?: StageflowHostOptions["agentDefinitions"];
  functionDefinitions?: StageflowHostOptions["functionDefinitions"];
  catalogStore?: StageflowHostOptions["catalogStore"];
  pipelineDefinitions?: StageflowHostOptions["pipelineDefinitions"];
  taskDefinitions?: StageflowHostOptions["taskDefinitions"];
  triggerDefinitions?: StageflowHostOptions["triggerDefinitions"];
  evalDefinitions?: StageflowHostOptions["evalDefinitions"];
  blobs?: StageflowHostOptions["blobs"];
  modelAccess?: StageflowHostOptions["modelAccess"];
  builtinTools?: StageflowHostOptions["builtinTools"];
  ownerResolver?: StageflowHostOptions["ownerResolver"];
  /** Where MCP sign-ins return and who they say the Host is; see `createHost`. Default: the environment. */
  mcpSignIn?: McpSignInSettings;
  env?: NodeJS.ProcessEnv;
};

/** Raw bytes, unparsed — for callers (webhook signature verification) that need the exact wire body. */
async function readRawBody(req: IncomingMessage): Promise<Buffer> {
  return readBodyBytes(req);
}

function contentTypeFor(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case ".html":
      return "text/html; charset=utf-8";
    case ".js":
      return "text/javascript; charset=utf-8";
    case ".css":
      return "text/css; charset=utf-8";
    case ".json":
      return "application/json; charset=utf-8";
    case ".svg":
      return "image/svg+xml";
    case ".png":
      return "image/png";
    case ".ico":
      return "image/x-icon";
    default:
      return "application/octet-stream";
  }
}

async function serveStatic(
  res: ServerResponse,
  uiDistDir: string,
  urlPath: string,
): Promise<boolean> {
  const safePath = decodePathSegment(urlPath.split("?")[0] ?? "/");
  let rel = safePath === "/" ? "index.html" : safePath.replace(/^\//, "");
  if (rel.includes("..")) {
    json(res, 400, { error: "Invalid path" });
    return true;
  }

  let filePath = path.join(uiDistDir, rel);
  try {
    await runsGetCall(() => access(filePath));
  } catch {
    filePath = path.join(uiDistDir, "index.html");
    try {
      await runsGetCall(() => access(filePath));
    } catch {
      return false;
    }
  }

  const data = await runsGetCall(() => readFile(filePath));
  res.writeHead(200, { "Content-Type": contentTypeFor(filePath) });
  res.end(data);
  return true;
}

function isUpdatePath(pathname: string): boolean {
  return pathname === "/api/update" || pathname.startsWith("/api/update/");
}

function isCredentialMutatingApi(method: string, pathname: string): boolean {
  if (method !== "POST") return false;
  return (
    isLiveViewInputPath(method, pathname) ||
    isLiveViewDialogPath(method, pathname) ||
    isLiveViewReopenTabPath(method, pathname) ||
    isLiveViewNavigatePath(method, pathname) ||
    /^\/api\/providers\/[^/]+\/login$/.test(pathname) ||
    /^\/api\/providers\/[^/]+\/login\/[^/]+\/answer$/.test(pathname) ||
    /^\/api\/providers\/[^/]+\/login\/[^/]+\/cancel$/.test(pathname) ||
    /^\/api\/providers\/[^/]+\/logout$/.test(pathname)
  );
}

export function defaultUiDistDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  if (path.basename(path.dirname(here)) === "src") {
    return path.resolve(here, "../../dist/ui");
  }
  return path.resolve(here, "../ui");
}

export type OperatorRouteDeps = {
  /** Owner of Host-level work no request starts (`StageflowHostBootstrap.hostOwner`). */
  hostOwner: OwnerScope;
  /** Agent roots schedules and public web chat serve (`StageflowHostBootstrap.agentRoots`). Default: `catalogAgentRoots`. */
  agentRoots?: AgentRootsSource;
  /** Which owner each project root belongs to (`StageflowHostBootstrap.ownerRoots`). Default: one on `store`, `hostOwner` and `cwd`. */
  ownerRoots?: OwnerRoots;
  /** False when the Host picks folders and file names itself. */
  fileChoice?: boolean;
  /** `createHost({ hostProfile })`. */
  hostProfile?: HostProfileResolver;
  manager: RunManager;
  store: RunStore;
  cwd: string;
  agentDir: string;
  rootDir: string;
  providerAuthContext: ProviderAuthContext | undefined;
  /** Omit for a headless service (e.g. `sf mcp`) — GETs outside the API surface just 404. */
  uiDistDir?: string;
  allowedHosts?: AllowedHosts;
  controlTokens?: ControlTokens;
  /** The one-archive-at-a-time slot. Omit it: each server makes its own. A test hands in one it holds to see the 409. */
  archiveSlot?: ArchiveSlot;
  /** Test seams for live view (fake relay, clock, audit sink); production builds everything from persisted state. */
  liveView?: Omit<LiveViewRoutesOptions, "store" | "controlTokens">;
  /** Live shutdown controller; set after listen so restore can beginDrain. */
  getShutdown?: () => import("./shutdown.js").ShutdownController | undefined;
  /**
   * Optional AgentPort (tests inject the fake host).
   * Distinct from StagePort. Defaults to resolveAgentPort (Pi).
   * The fake host remains available via createWorkshopOperatorHost.
   */
  workshopOperatorHost?: AgentPort;
  /**
   * Optional durable Workshop chat registry (host sessions keyed by session id).
   * Defaults to a registry owned by this route surface.
   */
  workshopChatRegistry?: WorkshopChatSessionRegistry;
  agentAuthorChat: AgentAuthorChat;
  guideChat: GuideChat;
  workshopPin: WorkshopPinCoordinator;
  drafts?: import("../drafts/draftStore.js").DraftStorePort;
  /** Injectable agent chat backend (tests). Defaults to Pi conversation host. */
  agentConversationBackend?: ConversationBackend;
  consumerAuthorization?: import("../identity/authorization.js").ConsumerAuthorization;
  consumerIdentity?: import("../identity/ownerIdentities.js").OwnerConsumerIdentities;
  /** Shared with MCP when set by bootstrap. */
  agentHost?: AgentHostContext;
  /**
   * The Host's durable timer store and handler slots. Omit it (tests): the agent schedule
   * source runs its own in-memory timers and driver.
   */
  timers?: HostTimers;
  /** Shared with MCP when set by bootstrap. */
  functionService?: import("../functions/service.js").FunctionService;
  catalogDefinitions?: import("../catalog/definitionService.js").CatalogDefinitionService;
  /** Shared with MCP when set by bootstrap. */
  functionInvoker?: import("../functions/invoke.js").FunctionInvoker;
  /** Bootstrap fills this once the operator host exists, so evals can run against it. */
  operatorHostSlot?: { current?: import("../operatorAgent/types.js").OperatorAgentHost };
  evalRunManager?: EvalRunManager;
  /** Wired by the eval manager; until then the internal eval callback answers 404. */
  evalServices?: EvalServices;
  /** Host artifact services; the Guide shares their program-validation gate. */
  artifacts?: import("../artifacts/bindingQuery.js").ArtifactHostServices;
  /** Host card limiter; the Guide shares it with agents. */
  cardRate?: import("../genui/budget.js").CardRateLimiter;
  /** Host workspace provision memory; a Guide write records its result here. */
  workspaceCatalogState?: import("../project/workspaceCatalog.js").WorkspaceCatalogState;
  /** Host connections. Guide and MCP use the same service the console does. */
  channels?: ChannelService;
  /** Shared secret source from Host bootstrap. */
  secretSource?: import("../secrets/secretSource.js").SecretSource;
  /** Channel-namespace secrets for trigger routes. */
  secrets?: import("../channels/secretStore.js").ChannelSecretStore;
  /** Delivery dedupe for webhook triggers. */
  inboundEvents?: import("../inbound/inboundEventStore.js").InboundEventStore;
  /** Host memories. Guide and MCP use the same host the console does. */
  memories?: MemoryHost;
  /** Filled as the sandbox listener starts; Guide reads cardsReachable for HTML cards. */
  sandboxAdvertised?: { origins: string[]; cardsReachable: boolean };
  updateService?: import("../update/updateService.js").UpdateService;
  /** Host-owned model catalog. */
  modelCatalog: ModelCatalog;
  /** Host-owned model access for the operator agent. */
  modelAccess: ModelAccess;
  /** OpenRouter session output cap from Host config. */
  openRouterMaxTokens?: number;
};

/**
 * The full operator-console route surface: REST API (runs, stages,
 * catalog, settings, providers) plus, when `uiDistDir` is given, static
 * console UI file serving. Shared by `startUiServer` (browser-facing) and
 * `startMcpServer` (headless global-service daemon) — both need the REST
 * API; only the former needs the UI files.
 */
export type OperatorRoutes = ((ctx: HttpHostRouteContext) => Promise<boolean | void>) & {
  /** Ends live view streams, credentials and relay sessions. Browsers are not torn down. */
  dispose(): Promise<void>;
};

export function createOperatorRoutes(deps: OperatorRouteDeps): Promise<OperatorRoutes> {
  // What these routes start (agent schedules, their timers) is this Host's work.
  return runInHost(deps.hostOwner, () => buildOperatorRoutes(deps));
}

async function buildOperatorRoutes(deps: OperatorRouteDeps): Promise<OperatorRoutes> {
  const {
    manager,
    store,
    cwd,
    agentDir,
    rootDir,
    providerAuthContext,
    uiDistDir,
    workshopOperatorHost,
    agentConversationBackend,
    agentHost: injectedHost,
    evalServices,
  } = deps;
  const agentConnection = injectedHost ? undefined : sqliteConnectionFromStore(store);
  const ownerRoots = deps.ownerRoots ?? new OwnerRoots({ hostOwner: deps.hostOwner, cwd, store, hostPlacesFiles: deps.fileChoice === false });
  const agentRoots = ownerRoots.ownedRoots(
    deps.agentRoots ??
      catalogAgentRoots({ hostOwner: deps.hostOwner, cwd, registered: () => store.listRegisteredProjectsAllOwners() }),
  );
  /** The root an /api/agents or /api/functions request acts on: `?project_root=`, else the request owner's default. */
  const requestFileRoot = (url: URL, method: string): Promise<string> =>
    resolveOwnerFileRoot({
      ownerRoots,
      store,
      cwd,
      owner: getRequestOwner(),
      requested: url.searchParams.get("project_root") ?? undefined,
      write: method !== "GET",
    });
  const agentHost =
    injectedHost ??
    (agentConnection
      ? await createAgentHostContext({
          hostOwner: deps.hostOwner,
          agentRoots,
          ...(deps.consumerAuthorization && !isCapabilityDisabledByHost("consumer_identity") ? { consumerAuthorization: deps.consumerAuthorization } : {}),
          cwd,
          agentDir,
          connection: agentConnection,
          functions: deps.functionInvoker ?? createFunctionInvoker({ store: store.functions }),
          modelCatalog: deps.modelCatalog,
          ...(agentConversationBackend ? { backend: agentConversationBackend } : {}),
        })
      : undefined);
  /** Agent revisions read by channel publishing: the agent host's own store. */
  const channelAgentStore = agentHost?.store;
  const ownTimers: HostTimers | undefined =
    agentHost && !deps.timers ? { store: new MemoryTimerStore(), poke: () => {}, agentSchedule: {} } : undefined;
  const hostTimers = deps.timers ?? ownTimers;
  const ownTimerDriver =
    ownTimers !== undefined
      ? createLocalTimerDriver({
          store: ownTimers.store,
          runStore: store,
          handlers: {
            "trigger.schedule": noopTimerHandler,
            "trigger.github_poll": noopTimerHandler,
            "trigger.reconcile": (timer) => (ownTimers.agentSchedule.reconcile ?? noopTimerHandler)(timer),
            "agent.schedule": (timer) => (ownTimers.agentSchedule.fire ?? noopTimerHandler)(timer),
          },
        })
      : undefined;
  if (ownTimers !== undefined && ownTimerDriver !== undefined) ownTimers.poke = () => ownTimerDriver.poke();
  // One schedule source per (owner, agent root); each fire runs in its owner's scope and root.
  const agentScheduleSource =
    agentHost && hostTimers
      ? new AgentScheduleSet({
          owner: deps.hostOwner,
          roots: agentRoots,
          service: agentHost.service,
          intervalMs: agentScheduleTickIntervalMsFromEnv(),
          timers: hostTimers.store,
          poke: () => hostTimers.poke(),
        })
      : undefined;
  if (agentScheduleSource && hostTimers) {
    hostTimers.agentSchedule.reconcile = (timer) => agentScheduleSource.reconcile(timer);
    hostTimers.agentSchedule.fire = (timer) => agentScheduleSource.fire(timer);
  }
  void runWithoutAccess(() => agentScheduleSource
    ?.start(async (event) => {
      await runsGetCall(() =>
        agentHost!.chat.send({
          projectRoot: event.projectRoot,
          agentId: event.agentId,
          text: event.message,
          source: "schedule",
        }),
      );
    })
    .then(() => ownTimerDriver?.start())
    .catch((err: unknown) => {
      console.error(`agent schedule start failed: ${err instanceof Error ? err.message : String(err)}`);
    }));
  const workshopPin = deps.workshopPin;
  const draftsHost = createDraftsHost({ ...(deps.drafts ? { store: deps.drafts } : {}), hostOwner: deps.hostOwner });
  const operatorHost =
    workshopOperatorHost ??
    resolveAgentPort({
      owner: deps.hostOwner,
      cwd,
      projectRoot: cwd,
      ...(workshopPin ? { workshopPin } : {}),
      guideHtmlCardsAvailable: () => deps.sandboxAdvertised?.cardsReachable === true,
      modelAccess: deps.modelAccess,
      ...(deps.openRouterMaxTokens !== undefined ? { openRouterMaxTokens: deps.openRouterMaxTokens } : {}),
      guideDeps: {
        manager,
        store,
        drafts: draftsHost,
        ownerRoots,
        cwd,
        agentDir,
        projectRoot: guideWriteRoot(rootDir, deps.workspaceCatalogState),
        ...(deps.artifacts ? { artifacts: deps.artifacts } : {}),
        ...(deps.cardRate ? { cardRate: deps.cardRate } : {}),
        modelCatalog: deps.modelCatalog,
        ...(providerAuthContext ? { providerAuthContext } : {}),
        ...(deps.evalRunManager ? { evalRunManager: deps.evalRunManager } : {}),
        ...(deps.channels ? { channels: deps.channels } : {}),
        ...(deps.memories ? { memories: deps.memories } : {}),
        ...(agentHost
          ? {
              agentService: agentHost.service,
              agentChat: agentHost.chat,
              agentConversationBackend: agentHost.backend,
            }
          : {}),
        ...(deps.functionService ? { functionService: deps.functionService } : {}),
        ...(deps.functionInvoker ? { functionInvoker: deps.functionInvoker } : {}),
        ...(deps.catalogDefinitions ? { catalogDefinitions: deps.catalogDefinitions } : {}),
      },
    });
  if (deps.operatorHostSlot) deps.operatorHostSlot.current = operatorHost;
  const workshopChatRegistry =
    deps.workshopChatRegistry ??
    new WorkshopChatSessionRegistry(operatorHost, workshopPin);
  const agentAuthorChat = deps.agentAuthorChat;
  const guideChat = deps.guideChat;
  deps.updateService?.setWorkshopTurnsInFlight(() => workshopChatRegistry.turnsInFlightCount());
  const hostActivity = async (): Promise<HostActivity> => ({
    evals: deps.evalRunManager?.isBusy() ? 1 : 0,
    agent_turns: agentHost?.chat.activeTurnCount() ?? 0,
    author_turns:
      workshopChatRegistry.turnsInFlightCount() +
      agentAuthorChat.turnsInFlight() +
      guideChat.turnsInFlight(),
    // An unreadable schedule reads as due now, so a platform keeps the Host awake rather than miss it.
    next_agent_schedule_at: agentScheduleSource
      ? await runsGetCall(() =>
          agentScheduleSource.nextFireAt().catch(() => new Date().toISOString()),
        )
      : null,
  });
  const allowedHosts = deps.allowedHosts ?? resolveAllowedHosts();
  const controlTokens = deps.controlTokens ?? loadControlTokens();
  const archiveSlot = deps.archiveSlot ?? createArchiveSlot();
  const liveView = createLiveViewRoutes({ ...deps.liveView, store, controlTokens });
  liveView.attach(manager);
  const handler = async ({ req, res, url, pathname, method, boot }: HttpHostRouteContext) => {
      if (isLiveViewPath(pathname)) applyLiveViewHeaders(res);
      if (boot.serveBlocked !== undefined && pathname.startsWith("/api/")) {
        json(res, 503, {
          error: boot.serveBlocked.reason,
          code: boot.serveBlocked.code,
        });
        return true;
      }
      // The eval engine's callback authenticates with its eval run token, which also names the owner: no resolver.
      if (isEvalInternalPath(pathname)) {
        if (!assertAllowedHttpAccess(allowedHosts, req, res)) return true;
        if (await runsGetCall(() => handleEvalInternalRoutes(req, method, pathname, evalServices, res, json))) return true;
      }
      if (pathname.startsWith("/api/")) {
        if (
          !assertAllowedHttpAccess(allowedHosts, req, res, {
            requireOrigin: isCredentialMutatingApi(method, pathname),
            skipOriginHostMatch: isPublicChatApiPath(pathname),
          })
        ) {
          return true;
        }
        const scope = requiredScopeFor(method, pathname);
        if (scope !== null) {
          const authResult = enforceBearerAuth(
            controlTokens,
            req,
            res,
            scope,
            isUpdatePath(pathname) ? { body: { code: "update_not_allowed" } } : undefined,
          );
          if (!authResult.ok) return true;
          const auth = requestAuthFromBearer(authResult.auth, "rest");
          const resolved = await resolveRequestOwner(
            boot.ownerResolver,
            { surface: "rest", callerId: auth?.caller_id ?? null, request: req },
            res,
          );
          if (resolved === undefined) return true;
          const { owner, actor } = resolved;
          const tokenScope = authResult.auth ? tokenAccessScope(authResult.auth.scope) : "manage";
          const granted = narrowerScope(tokenScope, actor?.scope ?? "manage");
          if (!scopeAllows(granted, scope)) {
            json(res, 403, { ...insufficientScopeBody(scope), ...(isUpdatePath(pathname) ? { code: "update_not_allowed" } : {}) });
            return true;
          }
          const access = { scope: granted, ...(actor ? { actor } : {}) };
          return runWithRequestAuth(auth, () => runWithAccess(access, () => runWithOwner(owner, () => handleOperatorRequest())));
        }
      }

      // The unauthenticated surfaces below are refused here; every other route is refused once authenticated.
      if (PublicWebChat.owns(pathname) || (method === "POST" && matchAgentInboundPath(pathname))) {
        const off = disabledRouteCapability(method, pathname);
        if (off !== undefined) { json(res, 403, capabilityDisabledBody(off)); return true; }
      }

      // Agent webhooks authenticate by the provider's signature, and belong to the owner the URL names (the Host
      // owner for `/api/agent-inbound/<connection>`), never to the request's.
      const agentInbound = method === "POST" ? matchAgentInboundPath(pathname) : undefined;
      if (agentInbound) {
        if (!agentHost) { json(res, 503, { code: "agent.store_unavailable" }); return true; }
        const owner = agentInbound.ownerKey === undefined
          ? deps.hostOwner
          : await agentHost.communications.ownerFor((candidate) => agentInboundOwnerKey(candidate) === agentInbound.ownerKey);
        if (!owner) { json(res, 404, {}); return true; }
        const declared = Number(req.headers["content-length"] ?? 0);
        if (declared > 1024 * 1024) { json(res, 413, {}); return true; }
        const chunks: Buffer[] = [];
        let received = 0;
        for await (const chunk of req) {
          const buffer = typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer);
          received += buffer.length;
          if (received > 1024 * 1024) { json(res, 413, {}); req.destroy(); return true; }
          chunks.push(buffer);
        }
        const raw = Buffer.concat(chunks);
        const headers: Record<string, string | undefined> = {};
        for (const [name, value] of Object.entries(req.headers)) headers[name] = Array.isArray(value) ? value[0] : value;
        const outcome = await runWithOwner(owner, () =>
          runsGetCall(() => agentHost.communications.handle(owner, agentInbound.connectionId, headers, raw.toString("utf8"))),
        );
        json(res, outcome.status, outcome.body ?? {});
        return true;
      }
      // Public web chat is unauthenticated: its owner is the owner of the agent the slug names, never the request's.
      if (PublicWebChat.owns(pathname)) {
        if (!agentHost) { json(res, 503, { code: "web_chat.unavailable" }); return true; }
        return await runWithOwner(deps.hostOwner, () => runsGetCall(() => agentHost.publicChat.handle(req, res, method, pathname)));
      }
      const resolved = await resolveRequestOwner(boot.ownerResolver, { surface: "rest", callerId: null, request: req }, res);
      if (resolved === undefined) return true;
      const { owner, actor } = resolved;
      // Live view checks its own token or ticket; the person behind the request still limits it. A webhook
      // sender is not a person, so nothing else here is limited.
      if (actor && isLiveViewPath(pathname)) {
        return runWithAccess({ scope: actor.scope, actor }, () => runWithOwner(owner, () => handleOperatorRequest()));
      }
      return runWithOwner(owner, () => handleOperatorRequest());

      async function handleOperatorRequest(): Promise<boolean> {
      try {
        const refusedRoute =
          disabledRouteCapability(method, pathname) ??
          (isLiveViewPath(pathname) && isCapabilityDisabledByHost("browser_sessions") ? "browser_sessions" : undefined);
        if (refusedRoute !== undefined) {
          json(res, 403, capabilityDisabledBody(refusedRoute));
          return true;
        }
        const runId = runIdInApiPath(pathname);
        if (runId !== undefined && (await runsGetCall(() => runHiddenFrom(store, runId, getRequestOwner())))) {
          json(res, 404, { error: runNotFoundMessage(runId) });
          return true;
        }
        if (await runsGetCall(() => liveView.handle(req, res))) return true;

        if (method === "POST" && isAuthoringTurnPath(pathname)) {
          const refused = hostWorkRefusal();
          if (refused) {
            json(res, refused.status, { code: refused.code, error: refused.reason });
            return true;
          }
        }
        if (
          pathname === "/api/agent-author/chat" ||
          pathname === "/api/agent-author/undo" ||
          pathname === "/api/agent-author/sessions" ||
          pathname.startsWith("/api/agent-author/sessions/")
        ) {
          if (await runsGetCall(() => handleAgentAuthorRoutes(req, method, pathname, cwd, operatorHost, agentAuthorChat, res, json))) return true;
        }
        if (pathname === "/api/guide" || pathname.startsWith("/api/guide/")) {
          if (await runsGetCall(() => handleGuideRoutes(req, method, pathname, operatorHost, guideChat, res, json, draftsHost.current()))) return true;
        }
        if (handleInternalAgentRoutes(method, pathname, operatorHost, res, json)) return true;
        if (method === "GET" && uiDistDir !== undefined && /^\/chat\/[^/]+$/.test(pathname)) {
          const page = path.join(uiDistDir, "chat.html");
          try {
            const html = await runsGetCall(() => readFile(page));
            res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Robots-Tag": "noindex" });
            res.end(html);
            return true;
          } catch {
            json(res, 404, { error: "Chat page not built. Run npm run ui:build." });
            return true;
          }
        }
        if (pathname === "/api/channels") {
          try {
            const handled = await runsGetCall(() =>
              handleCatalogChannelRoutes(req, method, pathname, url, res, {
                store,
                ...(channelAgentStore ? { agents: channelAgentStore } : {}),
                json,
                readJsonBody,
                resolveProjectRoot: (requested, write) =>
                  resolveOwnerFileRoot({ ownerRoots, store, cwd, owner: getRequestOwner(), requested, write }),
                ...(agentHost
                  ? { syncAgent: async (projectRoot: string, agentId: string) => { await agentHost.service.get(projectRoot, agentId); } }
                  : {}),
              }),
            );
            if (handled) return true;
          } catch (err) {
            if (err instanceof CatalogPathError) {
              json(res, 400, catalogPathErrorBody(err));
              return true;
            }
            throw err;
          }
        }
        if (pathname === "/api/agents" || pathname.startsWith("/api/agents/")) {
          if (!agentHost) { json(res, 503, { code: "agent.store_unavailable" }); return true; }
          // Default: the owner's default root (the Host's own project for the Host owner). An explicit project_root
          // must be a known catalog root of this owner (writable for writes); its filesystem path, not its wire id,
          // is where agents/ lives.
          let agentProjectRoot: string;
          try {
            agentProjectRoot = await runsGetCall(() => requestFileRoot(url, method));
          } catch (err) {
            if (err instanceof CatalogPathError) {
              json(res, 400, catalogPathErrorBody(err));
              return true;
            }
            throw err;
          }
          if (await runsGetCall(() => handleAgentRoutes(req, method, pathname, agentHost, agentProjectRoot, res, json))) return true;
        }
        if (pathname === "/api/functions" || pathname.startsWith("/api/functions/")) {
          if (!deps.functionService) { json(res, 503, { code: "function.store_unavailable" }); return true; }
          let functionProjectRoot: string;
          try {
            functionProjectRoot = await runsGetCall(() => requestFileRoot(url, method));
          } catch (err) {
            if (err instanceof CatalogPathError) {
              json(res, 400, catalogPathErrorBody(err));
              return true;
            }
            throw err;
          }
          if (await runsGetCall(() => handleFunctionRoutes(req, method, pathname, deps.functionService!, functionProjectRoot, res, json, deps.functionInvoker))) return true;
        }
        if (pathname === "/api/identity" || pathname.startsWith("/api/identity/")) {
          // The request owner's consumer identity. A `consumerAuthorization` given to the Host is the Host owner's only.
          const identityOwner = getRequestOwner();
          const identityRuntime = deps.consumerIdentity ? await deps.consumerIdentity.ready(identityOwner) : undefined;
          const identityAuthorization = deps.consumerAuthorization
            ? sameOwner(identityOwner, deps.hostOwner) ? deps.consumerAuthorization : undefined
            : identityRuntime?.current();
          if (pathname === "/api/identity/setup" || pathname.startsWith("/api/identity/setup/")) {
            if (!assertAllowedHttpAccess({ entries: [] }, req, res, { requireOrigin: method !== "GET" })) return true;
            if (
              await runsGetCall(() =>
                handleIdentitySetupRoutes(
                  req,
                  method,
                  pathname,
                  identityRuntime,
                  Boolean(identityAuthorization),
                  res,
                  json,
                ),
              )
            )
              return true;
          }
          if (!identityAuthorization) { json(res, 503, { code: "identity.setup_required" }); return true; }
          if (await runsGetCall(() => handleIdentityRoutes(req, method, pathname, url, identityAuthorization, res, json))) return true;
        }
        if (pathname === "/api/memories" || pathname.startsWith("/api/memories/")) {
          if (!assertAllowedHttpAccess({ entries: [] }, req, res, { requireOrigin: method !== "GET" })) return true;
          if (!boot.memories) { json(res, 503, { code: "memory.unavailable" }); return true; }
          if (await runsGetCall(() => handleMemoryRoutes(req, method, pathname, boot.memories!, res, json))) return true;
        }
        if (pathname === "/api/artifacts" || pathname.startsWith("/api/artifacts/")) {
          if (await runsGetCall(() => handleArtifactRoutes(req, method, pathname, url, store, res, json, boot.artifacts))) return true;
        }
        if (pathname.startsWith("/api/a2a/")) {
          // The request owner's endpoint: the Host owner's is the Host's own, another owner's is at /a2a-owners/<key>/.
          const a2aManagement = !boot.a2aManagement
            ? undefined
            : boot.a2aEndpoints
              ? await runsGetCall(() => boot.a2aEndpoints!.management(getRequestOwner()))
              : sameOwner(getRequestOwner(), deps.hostOwner) ? boot.a2aManagement : undefined;
          if (!a2aManagement) { json(res, 503, { code: "a2a_unavailable", error: "A2A management is unavailable" }); return true; }
          if (await runsGetCall(() => handleA2aRoutes(req, method, pathname, a2aManagement, res, json))) return true;
        }
        if (pathname === "/api/telemetry" || pathname === "/api/telemetry/reset-id") {
          if (await runsGetCall(() => handleTelemetryRoutes(req, method, pathname, res, json))) return true;
        }
        if (pathname === "/api/update" || pathname.startsWith("/api/update/")) {
          if (!assertAllowedHttpAccess({ entries: [] }, req, res)) return true;
          if (await runsGetCall(() => handleUpdateRoutes(req, method, pathname, res, json, boot.updateService, url))) return true;
        }
        if (pathname === "/api/connections" || pathname.startsWith("/api/connections/")) {
          if (!assertAllowedHttpAccess({ entries: [] }, req, res, { requireOrigin: method !== "GET" })) return true;
          if (!boot.channels) { json(res, 503, { code: "CHANNEL_CONNECTION_FAILED" }); return true; }
          if (await runsGetCall(() => handleChannelRoutes(req, method, pathname, boot.channels!, res, json))) return true;
        }
        if (pathname === "/api/browser/profiles" || pathname.startsWith("/api/browser/profiles/")) {
          if (!assertAllowedHttpAccess({ entries: [] }, req, res, { requireOrigin: method !== "GET" })) return true;
          if (isCapabilityDisabledByHost("browser_sessions")) { json(res, 403, capabilityDisabledBody("browser_sessions")); return true; }
          if (!boot.browserProfiles) { json(res, 503, { code: "browser_profiles_unavailable" }); return true; }
          if (await runsGetCall(() => handleBrowserProfileRoutes(method, pathname, boot.browserProfiles!, res, json))) return true;
        }
        if (pathname.startsWith("/api/email/")) {
          if (!assertAllowedHttpAccess({ entries: [] }, req, res, { requireOrigin: ["POST", "PATCH", "DELETE"].includes(method) })) return true;
          // The accounts and their mail are the Host's own project's, on every route.
          if (isConfinedOwner()) { json(res, 403, { error: "Only the Host's owner can use this Host's email accounts.", code: "host_owner_only" }); return true; }
          if (!isCapabilityEnabled("inbound_email")) { json(res, 403, capabilityDisabledBody("inbound_email")); return true; }
          const email = boot.email;
          if (!email) { json(res, 503, { code: "EMAIL_CONNECTION_FAILED" }); return true; }
          await runsGetCall(() => handleEmailRoutes(req, res, pathname, email.accounts, email.mailbox, email.triggers));
          return true;
        }
        if (await handleRunReadRoutes(method, pathname, url, { store, cwd, ...(boot.artifacts.store !== undefined ? { artifacts: boot.artifacts.store } : {}) }, res, json)) return true;
        if (await handleHostDataRoutes(req, method, pathname, url, { store, archiveSlot, getShutdown: deps.getShutdown, auditLog }, res, json)) return true;
        const backupGetMatch = pathname.match(/^\/api\/backup\/([^/]+)$/);
        if (method === "GET" && backupGetMatch) {
          const name = decodePathSegment(backupGetMatch[1] ?? "");
          try {
            const filePath = await runsGetCall(() => resolveBackupDownloadPath(
              name,
              globalStageflowHome(),
            ));
            const st = statSync(filePath);
            res.writeHead(200, {
              "Content-Type": "application/octet-stream",
              "Content-Length": st.size,
              "Content-Disposition": `attachment; filename="${name}"`,
            });
            createReadStream(filePath).pipe(res);
          } catch (err) {
            if (err instanceof BackupError) {
              if (err.code === "backup_not_found") {
                json(res, 404, { error: err.message, code: "not_found" });
                return true;
              }
              json(res, 400, { error: err.message, code: err.code });
              return true;
            }
            throw err;
          }
          return true;
        }

        if (
          await handleProjectRoutes(req, method, pathname, {
            store,
            ownerRoots,
            ...(deps.functionService?.definitionSource === "store" || deps.catalogDefinitions?.enabled
              ? {
                  onRegistered: async (root: string) => {
                    if (deps.functionService?.definitionSource === "store") {
                      await deps.functionService.list(root).catch(() => undefined);
                    }
                    if (deps.catalogDefinitions?.enabled) {
                      await deps.catalogDefinitions.sync(getRequestOwner(), root).catch((error: unknown) => {
                        console.error(`catalog definition sync failed for ${root}`, error);
                      });
                    }
                  },
                }
              : {}),
          }, res, json)
        ) return true;
        if (await handleRunControlRoutes(req, method, pathname, url, { store, manager, cwd, auditLog, ...(deps.catalogDefinitions ? { catalogDefinitions: deps.catalogDefinitions } : {}) }, res, json)) return true;
        const memories = deps.memories ? { memories: deps.memories.store } : {};
        if (await handleCatalogFileRoutes(req, method, pathname, url, { store, cwd, workspaceCatalogState: boot.workspaceCatalogState, ...memories, ...(deps.catalogDefinitions ? { catalogDefinitions: deps.catalogDefinitions } : {}) }, res, json)) return true;
        if (await handleCatalogAuthoringRoutes(req, method, pathname, url, { store, cwd, ...memories, ...(deps.catalogDefinitions ? { catalogDefinitions: deps.catalogDefinitions } : {}) }, res, json)) return true;
        if (await handleDraftRoutes(req, method, pathname, { store, cwd, ...memories, ...(deps.catalogDefinitions ? { catalogDefinitions: deps.catalogDefinitions } : {}) }, res, json)) return true;
        const workshopRoutes = async (): Promise<boolean> =>
          (await handleWorkshopAutosaveRoutes(req, method, pathname, url, { store, cwd, drafts: draftsHost.current }, res, json)) ||
          (await handleWorkshopBuildRoutes(req, method, pathname, url, { store, cwd, drafts: draftsHost.current }, res, json)) ||
          (await handleWorkshopSessionRoutes(req, method, pathname, { operatorHost, workshopChatRegistry, drafts: draftsHost.current }, res, json)) ||
          (await handleWorkshopChatRoutes(req, method, pathname, { store, cwd, operatorHost, workshopChatRegistry, drafts: draftsHost.current, modelCatalog: boot.modelCatalog }, res, json));
        if (isConfinedOwner() && pathname.startsWith("/api/workshop/")) {
          const folders = await ownerRoots.ownedFolders(getRequestOwner());
          const tie = folders.length === 1 ? folders[0] : undefined;
          if (await runWithWorkshopRoots({ folders, ...(tie !== undefined ? { tie } : {}) }, workshopRoutes)) return true;
        } else if (await workshopRoutes()) return true;
        if (await handleModelRoutes(req, method, pathname, url, { store, cwd, modelCatalog: boot.modelCatalog }, res, json)) return true;
        if (
          await runsGetCall(() =>
            handleProviderRoutes(req, res, {
              cwd,
              readJsonBody,
              json,
              providerAuthContext,
              oauthSessions: boot.oauthSessions,
              onProviderConnected: () => {
                const workspace = boot.workspaceCatalogState.last();
                if (!workspace?.ok) return;
                void boot.starters.whenConnected({
                  cwd,
                  workspacePath: workspace.path,
                  catalog: boot.modelCatalog,
                  refresh: true,
                }).catch(() => undefined);
              },
            }),
          )
        ) {
          return true;
        }

        if (
          await runsGetCall(() =>
            handleProjectMcpRoutes(req, res, {
              projectRoot: rootDir,
              readJsonBody,
              json,
              ...(deps.secretSource ? { secretSource: deps.secretSource } : {}),
            }),
          )
        ) {
          return true;
        }

        if (
          await runsGetCall(() => handleEvalRoutes(req, res, {
            cwd,
            store,
            manager,
            evalRunManager: deps.evalRunManager,
            json,
            readJsonBody,
            auditLog,
            engineStatus: () => promptfooEngineStatus({ home: globalStageflowHome() }),
            agents: () => agentHost?.service,
            loadPrices: createJudgePriceLoader(boot.modelAccess, boot.hostOwner),
            triage: { judgeBackend: () => agentHost?.backend },
            isKnownModel: (id) => boot.modelCatalog.isKnown(id),
            modelCatalog: boot.modelCatalog,
            ...(deps.catalogDefinitions ? { catalogDefinitions: deps.catalogDefinitions } : {}),
          }))
        ) {
          return true;
        }

        if (
          await runsGetCall(() => handleTriggerRoutes(req, res, {
            cwd,
            manager,
            store,
            json,
            readJsonBody,
            readRawBody,
            auditLog,
            ...(deps.secrets ? { secrets: deps.secrets } : {}),
            ownerRoots,
            ...(deps.inboundEvents ? { inboundEvents: deps.inboundEvents } : {}),
            ...(deps.catalogDefinitions ? { catalogDefinitions: deps.catalogDefinitions } : {}),
          }))
        ) {
          return true;
        }

        if (await handleSkillRoutes(req, method, pathname, url, { store, cwd, agentDir }, res, json)) return true;

        if (method === "GET" && pathname === "/api/health") {
          await runsGetCall(() => handleApiHealth(req, res, boot, hostActivity));
          return true;
        }

        if (await handleSettingsRoutes(req, method, pathname, url, { store, manager, cwd, modelCatalog: boot.modelCatalog, capabilityWiring: { browserHost: boot.browserProfiles !== undefined, fileChoice: deps.fileChoice !== false }, ...(deps.hostProfile ? { hostProfile: deps.hostProfile } : {}), drafts: draftsHost.current }, res, json)) return true;
        // An API path no route answered is a 404, never the console page.
        if (pathname === "/api" || pathname.startsWith("/api/")) {
          json(res, 404, { error: "Not found", code: "not_found" });
          return true;
        }

        if (method === "GET" && uiDistDir !== undefined) {
          const served = await runsGetCall(() => serveStatic(res, uiDistDir, pathname));
          if (served) return true;
          json(res, 404, {
            error: "UI not built. Run npm run ui:build, or use Vite dev proxy.",
          });
          return true;
        }

        json(res, 404, { error: "Not found" });
        return true;
      } catch (err) {
        if (!res.headersSent && err instanceof CapabilityDisabledError) {
          json(res, 403, capabilityDisabledBody(err.capability));
          return true;
        }
        if (!res.headersSent && err instanceof HttpBodyError) {
          json(res, err.status, { error: err.message, code: err.code });
          return true;
        }
        if (!res.headersSent && (err instanceof InvalidWorkshopSessionIdError || err instanceof InvalidWorkshopBuildIdError)) {
          json(res, 400, { error: err.message, code: "invalid_id" });
          return true;
        }
        if (!res.headersSent && err instanceof SyntaxError && /JSON/.test(err.message)) {
          json(res, 400, { error: "Request body is not valid JSON", code: "invalid_json" });
          return true;
        }
        if (!res.headersSent) {
          json(res, 500, {
            error: err instanceof Error ? err.message : String(err),
          });
        }
        return true;
      }
      }
  };
  return Object.assign(handler, {
    dispose: async () => {
      if (agentScheduleSource) {
        await runsGetCall(() => agentScheduleSource.stop());
      }
      if (hostTimers) {
        delete hostTimers.agentSchedule.reconcile;
        delete hostTimers.agentSchedule.fire;
      }
      if (ownTimerDriver) {
        await runsGetCall(() => ownTimerDriver.stop());
      }
      if (!injectedHost && agentHost) {
        await runsGetCall(() => agentHost.stop());
      }
      await runsGetCall(() => liveView.dispose());
    },
  });
}

async function launchUiServer(
  boot: StageflowHostBootstrap,
  options: UiServerOptions,
  host: string,
  port: number,
  uiDistDir: string,
): Promise<UiServerHandle> {
  const { cwd, agentDir, rootDir } = boot;
  const providerAuthContext = boot.providerAuthContext;
  const allowedHosts = options.allowedHosts ?? resolveAllowedHosts(options.env);
  const controlTokens = options.controlTokens ?? loadControlTokens(options.env);

  let shutdown: ShutdownController | undefined;
  const routes: OperatorRoutes | ((ctx: HttpHostRouteContext) => Promise<boolean>) =
    boot.serveBlocked !== undefined ||
    boot.manager === undefined ||
    boot.store === undefined
      ? async () => false
      : await createOperatorRoutes({
          manager: boot.manager,
          store: boot.store,
          cwd,
          agentDir,
          rootDir,
          providerAuthContext,
          uiDistDir,
          allowedHosts,
          controlTokens,
          getShutdown: () => shutdown,
          ...(options.workshopOperatorHost
            ? { workshopOperatorHost: options.workshopOperatorHost }
            : {}),
          ...(boot.agentHost ? { agentHost: boot.agentHost } : {}),
          ...(boot.timers ? { timers: boot.timers } : {}),
          ...(boot.functionService ? { functionService: boot.functionService } : {}),
          ...(boot.functionInvoker ? { functionInvoker: boot.functionInvoker } : {}),
          ...(boot.catalogDefinitions ? { catalogDefinitions: boot.catalogDefinitions } : {}),
          artifacts: boot.artifacts,
          cardRate: boot.cardRate,
          workspaceCatalogState: boot.workspaceCatalogState,
          ...(boot.operatorHostSlot ? { operatorHostSlot: boot.operatorHostSlot } : {}),
          ...(boot.evalRunManager ? { evalRunManager: boot.evalRunManager } : {}),
          ...(boot.evalServices ? { evalServices: boot.evalServices } : {}),
          ...(boot.channels ? { channels: boot.channels } : {}),
          ...(boot.secretSource ? { secretSource: boot.secretSource } : {}),
          ...(boot.secrets ? { secrets: boot.secrets } : {}),
          ...(boot.inboundEvents ? { inboundEvents: boot.inboundEvents } : {}),
          ...(boot.memories ? { memories: boot.memories } : {}),
          ...(boot.sandboxAdvertised ? { sandboxAdvertised: boot.sandboxAdvertised } : {}),
          ...(options.agentConversationBackend
            ? { agentConversationBackend: options.agentConversationBackend }
            : {}),
          ...(options.consumerAuthorization ? { consumerAuthorization: options.consumerAuthorization } : {}),
          ...(boot.consumerIdentity ? { consumerIdentity: boot.consumerIdentity } : {}),
          ...(boot.updateService ? { updateService: boot.updateService } : {}),
          hostOwner: boot.hostOwner,
          ...(boot.agentRoots ? { agentRoots: boot.agentRoots } : {}),
          ...(boot.ownerRoots ? { ownerRoots: boot.ownerRoots } : {}),
          ...(options.fileChoice !== undefined ? { fileChoice: options.fileChoice } : {}),
          ...(options.hostProfile !== undefined ? { hostProfile: options.hostProfile } : {}),
          modelAccess: boot.modelAccess,
          ...(boot.hostConfig !== undefined ? { openRouterMaxTokens: boot.hostConfig.openRouterMaxTokens } : {}),
          modelCatalog: boot.modelCatalog,
          agentAuthorChat: boot.agentAuthorChat,
          guideChat: boot.guideChat,
          workshopPin: boot.workshopPin,
          ...(boot.drafts ? { drafts: boot.drafts } : {}),
        });
  const envelope = await runsGetCall(() =>
    createHttpHost({
      boot,
      host,
      port,
      allowedHosts,
      controlTokens,
      ...(options.controlTokensInjected === true ? { controlTokensInjected: true } : {}),
      ...(options.env !== undefined ? { env: options.env } : {}),
      routes,
      ...(boot.boundPort !== undefined ? { bound: boot.boundPort } : {}),
    }),
  );
  boot.setEvalCallbackBase?.(envelope.url);
  const consolePorts = readConsolePorts(options.env ?? process.env);
  if (consolePorts === "invalid") {
    rootLogger.child({ component: "sandbox" }).warn(
      "sandbox.console_ports_invalid",
      `${CONSOLE_PORTS_ENV} must list ports from 1 to 65535, comma-separated; it is ignored`,
      {},
    );
  }
  const sandbox = await runsGetCall(() =>
    startSandboxListener({
    consoleOrigins: consoleOriginsFor({
      listenHost: host,
      port: envelope.port,
      allowedHosts,
      publicUrl: resolveHostInfo(options.env).publicUrl,
      publicChatUrl: resolveHostInfo(options.env).publicChatUrl,
      consolePorts: consolePorts === "invalid" ? [] : consolePorts,
    }),
    hostPort: envelope.port,
    listenHost: host,
    ...(options.env !== undefined ? { env: options.env } : {}),
    }),
  );
  boot.sandboxOrigin = sandbox.origin;
  boot.sandboxOrigins = sandbox.origins;
  if (boot.sandboxAdvertised) {
    boot.sandboxAdvertised.origins = [...sandbox.origins];
    boot.sandboxAdvertised.cardsReachable = htmlCardsReachable(sandbox.origins, resolveHostInfo(options.env).publicUrl, resolveHostInfo(options.env).publicChatUrl);
  }
  attachSandboxShutdown(envelope.server, sandbox);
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
  envelope.server.close = ((callback?: (error?: Error) => void) => closeServer(error => {
    const tasks: Array<Promise<unknown>> = [
      boot.email?.stop() ?? Promise.resolve(),
      sandbox.close(),
    ];
    if (!shutdown?.isDraining()) tasks.push(shutdownHostTelemetry(boot.telemetry));
    void Promise.all(tasks).then(() => callback?.(error), () => callback?.(error ?? new Error("Host shutdown failed")));
  })) as typeof envelope.server.close;
  envelope.server.on("close", () => {
    shutdown?.uninstall();
    if (!shutdown?.isDraining()) {
      uninstallHostTelemetry(boot.telemetry);
      void boot.runtime?.dispose();
    }
    if ("dispose" in routes) void routes.dispose();
  });
  return { ...envelope, shutdown, consoleLogin: boot.consoleLogin, boot };
}

export async function startUiServer(
  options: UiServerOptions,
): Promise<UiServerHandle> {
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? DEFAULT_PORT;
  const uiDistDir = options.uiDistDir ?? defaultUiDistDir();
  const releaseSignIn = claimMcpSignInSettings(readMcpSignInSettings(options.env ?? process.env, options.mcpSignIn));
  const boot = await runsGetCall(() =>
    bootstrapStageflowHost({
      ...(options as StageflowHostOptions),
      listen: { host, port },
    }),
  ).catch((error: unknown) => {
    releaseSignIn();
    throw error;
  });
  try {
    const handle = await runsGetCall(() =>
      launchUiServer(boot, options, host, port, uiDistDir),
    );
    handle.server.on("close", releaseSignIn);
    return handle;
  } catch (error) {
    releaseSignIn();
    void boot.runtime?.dispose();
    boot.telemetry.dispose();
    uninstallHostTelemetry(boot.telemetry);
    throw error;
  }
}

export { DEFAULT_PORT };

/** The run a `/api/runs/<id>/...` path names; reserved words such as `gc` are not runs and pass the owner check. */
function runIdInApiPath(pathname: string): string | undefined {
  const match = /^\/api\/runs\/([^/]+)/.exec(pathname);
  if (match === null) return undefined;
  try {
    return decodeURIComponent(match[1]!);
  } catch {
    return undefined;
  }
}

function isAuthoringTurnPath(pathname: string): boolean {
  return (
    pathname === "/api/agent-author/chat" ||
    pathname === "/api/workshop/chat" ||
    /^\/api\/guide\/threads\/[^/]+\/messages$/.test(pathname)
  );
}
