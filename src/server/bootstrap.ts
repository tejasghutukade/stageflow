import { isCapabilityDisabledByHost, isCapabilityEnabled } from "./hostCapabilities.js";
import { Effect } from "effect";
import { runEffect } from "../effect/runEffect.js";
import "../telemetry/installEnvSnapshot.js";
import "../artifacts/library/telemetryEnv.js";
import path from "node:path";
import { createA2aHost, type A2aHost } from "../a2a/server.js";
import { A2aManagement } from "../a2a/management.js";
import { ChannelSecretStore } from "../channels/secretStore.js";
import { A2aStorage, defaultA2aBlobStore } from "../a2a/storage.js";
import type { BlobStore } from "../blobs/blobStore.js";
import type { StagePort } from "../agent/port.js";
import {
  createProviderAuthRuntime,
  defaultContext as defaultProviderAuthContext,
  type ProviderAuthContext,
} from "../agent/providerAuth.js";
import type Database from "better-sqlite3";
import { createFunctionInvoker } from "../functions/invoke.js";
import { bindHostFunctionRuntime, createHostFunctionRuntime } from "../functions/hostExecutor.js";
import { FunctionService } from "../functions/service.js";
import { workspaceCatalogPath } from "../project/workspaceCatalog.js";
import { CatalogDefinitionService } from "../catalog/definitionService.js";
import { MemoryCatalogDefinitionStore } from "../catalog/memoryDefinitionStore.js";
import { SqliteCatalogDefinitionStore } from "../runstore/sqlite/catalogDefinitionStore.js";
import type { CatalogDefinitionStore } from "../catalog/definitionStore.js";
import {
  artifactStoreFromStore,
  createRunStoreWithConnection,
  sqliteConnectionFromStore,
  type RunStoreKind,
} from "../runstore/createStore.js";
import { MemoryArtifactStore } from "../artifacts/memoryStore.js";
import { authorSessionStoreFromDrafts } from "../drafts/authorDrafts.js";
import type { ArtifactStorePort } from "../artifacts/storePort.js";
import type { RunTerminalHook } from "../runstore/port.js";
import { noteRunTerminal } from "../telemetry/productEvents.js";
import { a2aConfigDocument } from "../a2a/configDocument.js";
import { resolveA2aConfigPath } from "../a2a/configDiscovery.js";
import { ensureProjectRootsFromEnv } from "../project/ensureProjectRootsFromEnv.js";
import { ensureGlobalHome, globalStageflowHome } from "../project/globalHome.js";
import { hostSecretSource } from "../secrets/hostSecretSource.js";
import {
  createWorkspaceCatalogState,
  type WorkspaceCatalogState,
  type WorkspaceProvisionResult,
} from "../project/workspaceCatalog.js";
import { resolveStageflowContext } from "../project/resolveStageflowContext.js";
import { findProjectRoot } from "../project/findProjectRoot.js";
import type { RunStore } from "../runstore/port.js";
import type { RunEventStore } from "../engine/eventStore.js";
import type { RevisionStore } from "../catalog/revisionStore.js";
import type { TimerStore } from "../timers/timerStore.js";
import { warnDurableRootDiskIfNeeded } from "../runstore/diskUsage.js";
import { assertStoreFilesystemSupported } from "../runstore/storeFilesystem.js";
import type { StoreFilesystemClassification } from "../runstore/storeFilesystem.js";
import {
  assertStoreQuickCheck,
  isSqliteCorruptError,
  maybeCheckpointResidualWal,
  rethrowAsStoreIntegrityFailed,
} from "../runstore/sqlite/applyStorePragmas.js";
import type { StageBrowserSupport } from "../browser/browserHost.js";
import { consoleStageBrowserSupport } from "../browser/stageBrowserEnv.js";
import { storedBrowserOwners } from "../runtime/browserOwners.js";
import { createHostProfileCatalog, createOwnerProfileCatalog, type ProfileCatalog } from "../browser/profileCatalog.js";
import { createRunLiveness } from "../browser/runLiveness.js";
import { createArtifactHostServices, type ArtifactHostServices } from "../artifacts/bindingQuery.js";
import type { SessionArtifactScope } from "../artifacts/sessionScope.js";
import { createSessionArtifactScope } from "../artifacts/sessionScope.js";
import { ensureArtifactSearchIndex, repairArtifactSearchOnHostStart, stopArtifactSearchRepair } from "../artifacts/search.js";
import { RunManager } from "../runtime/runManager.js";
import { EvalRunManager } from "../evals/manager.js";
import { createStageCaseRunner } from "../evals/runner/stageCaseRunner.js";
import { getEngine } from "../evals/engine/index.js";
import { RunTokenRegistry } from "../evals/engine/promptfoo/runTokens.js";
import { EVAL_DEFAULT_ENGINE } from "../evals/manager.js";
import type { EvalInternalServices } from "./evalInternalRoutes.js";
import { PACKAGE_VERSION } from "../package-meta.js";
import {
  ScheduleSource,
  triggerTickIntervalMsFromEnv,
} from "../runtime/scheduleSource.js";
import {
  GithubPollSource,
  githubPollIntervalMsFromEnv,
} from "../runtime/githubPollSource.js";
import { EmailSource } from "../runtime/emailSource.js";
import { OwnerTriggerSources } from "../runtime/ownerTriggerSources.js";
import { OwnerChannelServices } from "../channels/ownerChannels.js";
import { defaultAgentProjectRoot } from "../agents/projectRoot.js";
import { runWithOwner } from "../owner/context.js";
import { OwnerConsumerIdentities } from "../identity/ownerIdentities.js";
import { OwnerA2aEndpoints } from "../a2a/ownerEndpoints.js";
import { withDeclaredArtifactIndex } from "../artifacts/indexDeclared.js";
import { SqliteTimerStore } from "../runstore/sqlite/timerStore.js";
import { SqliteInboundEventStore } from "../runstore/sqlite/inboundEventStore.js";
import { MemoryInboundEventStore, type InboundEventStore } from "../inbound/inboundEventStore.js";
import { createLocalTimerDriver, type TimerHandler } from "../timers/localTimerDriver.js";
import { noopTimerHandler, type HostTimers } from "../timers/hostTimers.js";
import { MemoryTimerStore } from "../timers/memoryTimerStore.js";
import { createOAuthLoginSessionManager, type OAuthLoginSessionManager } from "../agent/oauthSessionManager.js";
import { createEmailHost, type EmailHost } from "../email/host.js";
import { StageProcessLauncher } from "../runtime/stageProcessLauncher.js";
import { EmailTriggers } from "../email/triggers.js";
import { MemoryEmailTriggerStore } from "../email/memoryTriggerStore.js";
import type { EmailTriggerStorePort } from "../email/triggerStorePort.js";
import { openHostEmailTriggerStore } from "../runstore/sqlite/emailTriggerStore.js";
import { startChannelService, type ChannelService } from "../channels/service.js";
import { memoryHostFor, type MemoryHost } from "../memory/host.js";
import type { MemoryStorePort } from "../memory/store.js";
import type { OwnerScope } from "../owner/ownerScope.js";
import { localOwnerResolver, resolveOwnerOrThrow, type OwnerResolver } from "../owner/resolve.js";
import { fireTrigger } from "../runtime/triggerRunner.js";
import type { TriggerFireEvent } from "../runtime/triggerPort.js";
import {
  createRunChangeBus,
  getRunChangeBusFromWrappedStore,
  isRunStoreWrapped,
  wrapRunStoreWithChangeBus,
  type RunChangeBus,
} from "../runtime/runChangeBus.js";
import {
  createMcpHttpHandler,
  resolveMcpStateless,
  type McpHttpHandler,
} from "../mcp/server.js";
import {
  loadHostConfig,
  type HostConfig,
} from "../config/hostConfig.js";
import { bootProviderConfig } from "../agent/bootProviderConfig.js";
import {
  applyPendingRestoreAtBoot,
  type BootRestoreOutcome,
} from "../runstore/restore.js";
import { assertTmpdirUsable } from "../runstore/assertTmpdir.js";
import { logger as rootLogger } from "../logging/logger.js";
import { ModelCatalog } from "../models/catalog.js";
import { createHostModelAccess } from "../models/localModelAccess.js";
import type { ModelAccess } from "../models/modelAccess.js";
import { createAgentAuthorChat, type AgentAuthorChat } from "../agents/authorChat.js";
import { createGuideChat, type GuideChat } from "../guide/chat.js";
import { createWorkshopPinCoordinator, type WorkshopPinCoordinator } from "../workshop/workshopPin.js";
import { createStarterInstalls, type StarterInstalls } from "../project/starters.js";
import { createConsoleLogin, type ConsoleLogin } from "./consoleLogin.js";
import { createCardRateLimiter, type CardRateLimiter } from "../genui/budget.js";
import { createAgentCaseRunner } from "../evals/runner/agentCaseRunner.js";
import { createEvalCaseRunner } from "../evals/runner/caseRunner.js";
import { createInternalAgentCaseRunner } from "../evals/runner/internalAgentCaseRunner.js";
import { describeInternalAgents, internalAgentsVisible } from "../operatorAgent/internalAgents.js";
import type { OperatorAgentHost } from "../operatorAgent/types.js";
import { createJudgePriceLoader } from "../evals/engine/promptfoo/judgeServices.js";
import { requestOwnerOr, runInHost } from "../owner/context.js";
import { createAgentHostContext, type AgentHostContext } from "../agents/hostContext.js";
import { OwnerRoots, type DefaultProjectRootFor } from "../agents/ownerRoots.js";
import type { AgentStorePort } from "../agents/storePort.js";
import { catalogAgentRoots, type AgentRootsSource } from "../agents/projectRoot.js";
import { SqliteAgentStore } from "../runstore/sqlite/agentStore.js";
import type { ConversationBackend } from "../agents/sessions.js";
import { bindHostPort, type BoundHostPort } from "./createHttpHost.js";
import { acquireHostLock, installHostLockExitHook } from "./hostLock.js";
import { createHostRuntime, type HostRuntime } from "./hostRuntime.js";
import { createStartupUnwind } from "./startupUnwind.js";
import { createTelemetryConsent, telemetryForcedOn } from "../telemetry/consent.js";
import {
  createTelemetryEmitter,
  installHostTelemetry,
  TELEMETRY_HEARTBEAT_INTERVAL_MS,
  uninstallHostTelemetry,
  type TelemetryEmitter,
} from "../telemetry/emitter.js";
import { readTelemetryEnvSnapshot } from "../telemetry/envSnapshot.js";
import { hostStartedProperties } from "../telemetry/hostFacts.js";
import { createPostHogTelemetrySink } from "../telemetry/posthogSink.js";
import type { TelemetrySink } from "../telemetry/sink.js";
import { UpdateService, type UpdateServiceDeps } from "../update/updateService.js";
import { drainFromRunManager, type UpdateDrain } from "../update/runManagerDrain.js";
import { resolveStageHeartbeatMs, startStageHeartbeat } from "../runtime/stageHeartbeat.js";
import {
  createLivePreflightReaders,
  createLivePreflightSignals,
} from "../update/livePreflight.js";
import { probeInstallEnvironmentFromProcess } from "../update/liveInstallProbe.js";
import type { InstallDescriptor } from "../update/types.js";

export const DEFAULT_GC_INTERVAL_MS = 60 * 60 * 1000;

/** The run store with `revisions` answered by the given store; the run store itself when none is given. */
function withRevisionStore(store: RunStore, revisions: RevisionStore | undefined): RunStore {
  if (revisions === undefined || revisions === store.revisions) return store;
  // Methods and accessors run against the store itself, so a store with #private fields keeps working.
  return new Proxy(store, {
    get(target, prop) {
      if (prop === "revisions") return revisions;
      const value: unknown = Reflect.get(target, prop, target);
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
}

/** An injected run store with no artifact index and no injected artifact store: keep artifacts in memory, and say so once. */
function memoryArtifactStore(log: { warn(event: string, message: string): void }): ArtifactStorePort {
  log.warn(
    "artifact.store_memory",
    "artifacts are kept in memory and will not survive a restart: the injected run store has no artifact index and no artifact store was given",
  );
  return new MemoryArtifactStore();
}

function hostBootCall<A>(run: () => Promise<A>): Promise<A> {
  return runEffect(
    Effect.tryPromise({
      try: run,
      catch: (cause): Error =>
        cause instanceof Error ? cause : new Error(String(cause)),
    }),
  );
}

export type StageflowHostOptions = {
  agent: StagePort;
  cwd?: string;
  agentDir?: string;
  rootDir?: string;
  store?: RunStore;
  storeKind?: RunStoreKind;
  /** The next engine's event log. Default: the one the run store keeps beside its rows (SQLite). */
  runEvents?: RunEventStore;
  /** Pipeline and agent revisions runs pin. Default: the run store's own `revisions`. */
  revisions?: RevisionStore;
  /** Durable timers for schedule triggers, GitHub polls and agent schedules. Default: SQLite, or memory without it. */
  timerStore?: TimerStore;
  /** Webhook and agent delivery dedupe. Default: SQLite, or memory without it. */
  inboundEvents?: InboundEventStore;
  /** Email trigger rules and dispatches. Default: SQLite under the global home, or memory with an injected run store that has none. */
  emailTriggerStore?: EmailTriggerStorePort;
  /** Artifact rows for every artifact path. Default: SQLite, or memory without it (logged once at boot). */
  artifactStore?: ArtifactStorePort;
  /** Agent definitions, revisions, sessions and turns. Default: SQLite; without SQLite and without it the Host has no agents. */
  agentStore?: AgentStorePort;
  /**
   * The (owner, project root) pairs whose agents run on schedules and answer public web chat. Default: the Host
   * owner's default agent root, then every owner's registered projects (`catalogAgentRoots`).
   */
  agentRoots?: AgentRootsSource;
  /**
   * The project root an owner other than the Host owner gets when it names none, for agents, functions and channels.
   * Default: none, and such a request is refused with `project_root_required`.
   */
  defaultProjectRoot?: DefaultProjectRootFor;
  fileChoice?: boolean;
  /** Public web chat: `generatedSlugsOnly` refuses links an author or a file chooses (`STAGEFLOW_WEB_CHAT_GENERATED_SLUGS=1`). */
  webChat?: { generatedSlugsOnly?: boolean };
  /** Managed consumer identity's database and settings (`createHost({ stores: { identity } })`). Default: files under `$STAGEFLOW_HOME`. */
  identityStores?: {
    store: import("../identity/storePort.js").IdentityStorePort;
    settings: import("../identity/runtime.js").IdentitySettingsStore;
  };
  /** Agent Author sessions and drafts (`createHost({ stores: { authorSessions } })`). Default: files under `$STAGEFLOW_HOME`. */
  authorSessions?: import("../agents/authorSessionStore.js").AuthorSessionStorePort;
  /** Workshop chat, builds and autosaves, Guide threads and owners' preferences (`stores.drafts`). Default: files. */
  drafts?: import("../drafts/draftStore.js").DraftStorePort;
  /** Memories (`createHost({ stores: { memories } })`). Default: folders under `$STAGEFLOW_HOME/memories`. */
  memoryStore?: MemoryStorePort;
  /** Where function definitions live: `files` (default) or `store` (`createHost({ functionDefinitions })`). */
  functionDefinitions?: "files" | "store";
  /** Where agent definitions live: `files` (default) or `store` (`createHost({ agentDefinitions })`). */
  agentDefinitions?: "files" | "store";
  /** Live catalog files (`createHost({ stores: { catalog } })`). */
  catalogStore?: CatalogDefinitionStore;
  /** Where pipeline definitions live: `files` (default) or `store`. */
  pipelineDefinitions?: "files" | "store";
  /** Where task definitions live: `files` (default) or `store`. */
  taskDefinitions?: "files" | "store";
  /** Where trigger definitions live: `files` (default) or `store`. */
  triggerDefinitions?: "files" | "store";
  /** Where evals and their datasets live: `files` (default) or `store`. */
  evalDefinitions?: "files" | "store";
  /** A2A artifact content. Default: files under the store root's `a2a-artifacts`. */
  blobs?: BlobStore;
  maxConcurrent?: number;
  providerAuthContext?: ProviderAuthContext;
  /** Test seam: inject fake model access. Production builds the local implementation. */
  /** `createHost({ builtinTools })`, handed to the stage worker. */
  builtinTools?: readonly import("../tools/stageToolNames.js").StageBuiltinToolName[];
  modelAccess?: ModelAccess;
  mcpStateless?: boolean;
  runChangeBus?: RunChangeBus;
  env?: NodeJS.ProcessEnv;
  hostConfig?: HostConfig;
  /** Skip HostConfig load (tests that inject store/manager pieces only). */
  skipHostConfig?: boolean;
  /** Browser support for the runs this Host executes; defaults to the local host with the live view relay. */
  browser?: StageBrowserSupport;
  emailTriggerQueue?: ConstructorParameters<typeof EmailTriggers>[0]["queue"];
  agentConversationBackend?: ConversationBackend;
  consumerAuthorization?: import("../identity/authorization.js").ConsumerAuthorization;
  /**
   * Bind this address before reconciling or otherwise mutating run data.
   * Omit for in-process bootstrap that does not listen.
   */
  listen?: { host: string; port: number };
  /** Delivery target for product telemetry. Tests pass a fake. Defaults to the PostHog sink. */
  telemetrySink?: TelemetrySink;
  /** Test seam for update registry and GitHub fetches. */
  updateFetch?: typeof fetch;
  updateNow?: () => number;
  updateProbe?: () => InstallDescriptor;
  /** When set, bootstrap uses this instead of constructing UpdateService. */
  updateService?: UpdateService;
  updateSkipSchedule?: boolean;
  updateLaunch?: import("../update/launchSpec.js").UpdateLaunchSpec;
  updateExecutor?: import("../update/executor.js").UpdateExecutor;
  updateDrain?: UpdateDrain;
  updateDrainDeadlineMs?: number;
  stageProcessLauncher?: import("../runtime/stageProcessLauncher.js").StageProcessLauncher;
  /** Test seam: inject a fake catalog. Production builds one for `cwd`. */
  modelCatalog?: ModelCatalog;
  agentAuthorChat?: AgentAuthorChat;
  guideChat?: GuideChat;
  workshopPin?: WorkshopPinCoordinator;
  /** Who owns each request and trigger. Default: every request belongs to the local owner. */
  ownerResolver?: OwnerResolver;
};

export type StageflowHostBootstrap = {
  a2a?: A2aHost;
  /** The Host owner's A2A management. */
  a2aManagement?: A2aManagement;
  /** Every owner's A2A endpoint and management: the Host owner's is `a2a` and `a2aManagement`. */
  a2aEndpoints?: OwnerA2aEndpoints;
  cwd: string;
  agentDir: string;
  rootDir: string;
  isGitProject: boolean;
  /** Absent when `serveBlocked` — store must not be opened after a failed restore. */
  store?: RunStore;
  /** Absent when `serveBlocked` — no RunManager lifecycle/resume. */
  manager?: RunManager;
  /** Eval runs: shared with HTTP routes and MCP. Absent when `manager` is. */
  evalRunManager?: EvalRunManager;
  /** Services for the internal eval callback route; absent when `evalRunManager` is. */
  evalServices?: EvalInternalServices;
  /** Set once the HTTP host is listening so the promptfoo provider knows where to call back. */
  setEvalCallbackBase?: (baseUrl: string) => void;
  runChangeBus: RunChangeBus;
  /** One runtime per Host over the Host layer. Absent when `serveBlocked`. */
  runtime?: HostRuntime;
  mcpStateless: boolean;
  providerAuthContext: ProviderAuthContext | undefined;
  mcpHandler: McpHttpHandler;
  hostConfig?: HostConfig;
  providerBoot?: Awaited<ReturnType<typeof bootProviderConfig>>;
  /** Periodic retention GC handle when enabled; already `.unref()`'d. */
  gcInterval?: NodeJS.Timeout;
  stopGcInterval: () => void;
  stopStageHeartbeat: () => void;
  workspaceCatalog?: WorkspaceProvisionResult;
  /** Stops the schedule-trigger tick loop started at boot. */
  stopScheduleSource: () => void;
  /** Stops the GitHub poll-trigger loop started at boot. */
  stopGithubPollSource: () => void;
  /** Stops the durable timer driver that runs schedule triggers, GitHub polls and agent schedules. */
  stopTimerDriver: () => Promise<void>;
  /** Timer store and handler slots shared with code that registers handlers after boot. */
  timers?: HostTimers;
  /** Stops the email-trigger IMAP/IDLE listeners started at boot. */
  stopEmailSource: () => void;
  /** Connections page read model and background health checks. */
  channels?: ChannelService;
  /** Host secret source; HTTP/MCP routes reuse it instead of opening their own. */
  secretSource?: import("../secrets/secretSource.js").SecretSource;
  /** Channel-namespace view of `secretSource` for trigger routes: the secrets of the current owner. */
  secrets?: import("../channels/secretStore.js").ChannelSecretStore;
  /** Webhook and agent delivery dedupe. Same database as the run store when SQLite is open. */
  inboundEvents?: InboundEventStore;
  /** Saved browser logins: the console list and the Delete and Switch back actions. */
  browserProfiles?: ProfileCatalog;
  /** Named markdown pages: the injected memory store's, else folders under `$STAGEFLOW_HOME/memories`. */
  memories?: MemoryHost;
  /** Shared agent store, chat controller, and conversation backend for HTTP/MCP. */
  agentHost?: AgentHostContext;
  /** The agent roots schedules and public web chat serve. Absent when the Host cannot serve. */
  agentRoots?: AgentRootsSource;
  /** Which owner each project root's agent, function and channel files belong to. */
  ownerRoots?: OwnerRoots;
  /** Shared function catalog for HTTP and MCP. */
  functionService?: import("../functions/service.js").FunctionService;
  catalogDefinitions?: CatalogDefinitionService;
  /** Shared function executor for HTTP and MCP. */
  functionInvoker?: import("../functions/invoke.js").FunctionInvoker;
  /** Host-managed consumer identity; absent when an embedder supplied its own `consumerAuthorization`. */
  consumerIdentity?: OwnerConsumerIdentities;
  /** Filled when the operator console host is created, so internal-agent evals can open a gated session. */
  operatorHostSlot?: { current?: OperatorAgentHost };
  /** Listen socket claimed before run-data mutation. The HTTP host adopts it. */
  boundPort?: BoundHostPort;
  email?: EmailHost & { triggers: EmailTriggers; stop: () => Promise<void> };
  /** Filesystem classification for `$STAGEFLOW_HOME` (Slot 8). */
  storeFilesystem?: StoreFilesystemClassification;
  sandboxOrigin?: string | null;
  sandboxOrigins?: string[];
  /** Filled after the sandbox listener starts; read at request time for HTML cards and public chat. */
  sandboxAdvertised?: { origins: string[]; cardsReachable: boolean };
  /**
   * When set, Host must not serve API/MCP (restore.failed or failed boot apply).
   * /livez still answers; /readyz fails.
   */
  serveBlocked?: { code: string; reason: string };
  /** Product telemetry for this Host. Later emitters call `getHostTelemetry()`. */
  telemetry: TelemetryEmitter;
  /** Background update checks and cached status. */
  updateService?: UpdateService;
  /** Resolves the owner of each REST, MCP and trigger request. */
  ownerResolver: OwnerResolver;
  /** Owner of Host-level work no request starts: the resolver's answer for `surface: "system"`. */
  hostOwner: OwnerScope;
  /** Console OAuth login sessions for provider routes. */
  oauthSessions: OAuthLoginSessionManager;
  /** The one way this Host opens a Pi model runtime. */
  modelAccess: ModelAccess;
  /** Connected-provider model list and default for this Host. */
  modelCatalog: ModelCatalog;
  agentAuthorChat: AgentAuthorChat;
  guideChat: GuideChat;
  drafts?: import("../drafts/draftStore.js").DraftStorePort;
  workshopPin: WorkshopPinCoordinator;
  artifacts: ArtifactHostServices;
  sessionArtifacts: SessionArtifactScope;
  consoleLogin: ConsoleLogin;
  workspaceCatalogState: WorkspaceCatalogState;
  starters: StarterInstalls;
  cardRate: CardRateLimiter;
};


/** Parse `STAGEFLOW_GC_INTERVAL_MS`; default 1h; `0` disables. */
export function gcIntervalMsFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): number {
  const raw = env.STAGEFLOW_GC_INTERVAL_MS;
  if (raw === undefined || raw.trim() === "") return DEFAULT_GC_INTERVAL_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_GC_INTERVAL_MS;
  return parsed;
}

/**
 * Start the unattended retention sweep. First fire is one interval after start
 * (`setInterval` semantics). Returns undefined when intervalMs is 0.
 */
export function startPeriodicRunGc(
  manager: RunManager,
  intervalMs: number,
  options?: {
    logError?: (message: string) => void;
  },
): NodeJS.Timeout | undefined {
  if (intervalMs <= 0) return undefined;
  const logError =
    options?.logError ??
    ((message: string) => {
      console.error(message);
    });
  let inFlight = false;
  return setInterval(() => {
    if (inFlight) return;
    inFlight = true;
    void manager
      .gcRuns({ execute: true, channel: "periodic" })
      .then((result) => {
        if (!result.ok) {
          logError(`periodic run GC failed: ${result.reason}`);
        }
      })
      .catch((err) => {
        logError(
          `periodic run GC failed: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      })
      .finally(() => {
        inFlight = false;
      });
  }, intervalMs).unref();
}

export async function bootstrapStageflowHost(
  options: StageflowHostOptions,
): Promise<StageflowHostBootstrap> {
  process.env.PI_MCP_ADAPTER_DISABLE_AUTH_CACHE = "1";
  const env = options.env ?? process.env;
  const ownerResolver = options.ownerResolver ?? localOwnerResolver;
  const hostOwner = await resolveOwnerOrThrow(ownerResolver, { surface: "system", callerId: null });
  // Sources, timers and listeners started here keep knowing which Host they serve.
  return runInHost(hostOwner, () => bootstrapAsHost(options, env, ownerResolver, hostOwner));
}

async function bootstrapAsHost(
  options: StageflowHostOptions,
  env: NodeJS.ProcessEnv,
  ownerResolver: OwnerResolver,
  hostOwner: OwnerScope,
): Promise<StageflowHostBootstrap> {
  const invocationCwd = options.cwd ?? process.cwd();
  const ctx = await hostBootCall(() => resolveStageflowContext(invocationCwd));
  const cwd = ctx.invocationCwd;
  void globalStageflowHome();
  ensureGlobalHome();
  const secretSource = hostSecretSource(ctx.globalHome);
  assertTmpdirUsable(env);
  const hostConfig =
    options.hostConfig ??
    (options.skipHostConfig
      ? undefined
      : loadHostConfig({
          env,
          homeDir: ctx.globalHome,
          overrides:
            options.maxConcurrent !== undefined
              ? { maxConcurrentRuns: options.maxConcurrent }
              : undefined,
        }));
  for (const warning of hostConfig?.warnings ?? []) {
    console.warn(`stageflow: ${warning}`);
  }
  const modelAccess = options.modelAccess ?? createHostModelAccess();
  const providerAuthContext: ProviderAuthContext | undefined =
    options.providerAuthContext ??
    { ...defaultProviderAuthContext, createRuntime: createProviderAuthRuntime(modelAccess, hostOwner) };
  const providerBoot = options.skipHostConfig
    ? undefined
    : await hostBootCall(() =>
        bootProviderConfig({
          cwd: invocationCwd,
          env,
          requireProviders: hostConfig?.requireProviders,
          authContext: providerAuthContext,
        }),
      );
  const agentDir = options.agentDir ?? path.join(ctx.globalHome, "agent");
  const rootDir = options.rootDir ?? ctx.projectRoot;
  // Validate project account configuration before starting host resources.
  const oauthSessions = createOAuthLoginSessionManager();
  const emailHost = createEmailHost(rootDir, hostOwner);
  await emailHost.accounts.open();
  const sessionArtifacts = createSessionArtifactScope();
  const consoleLogin = createConsoleLogin();
  const workspaceCatalogState = createWorkspaceCatalogState();
  const starters = createStarterInstalls();
  const cardRate = createCardRateLimiter();
  const modelCatalog = options.modelCatalog ?? new ModelCatalog({ cwd, modelAccess, owner: hostOwner });
  // Agent Author sessions are kept per owner: in the injected store, else in files under $STAGEFLOW_HOME.
  const agentAuthorChat =
    options.agentAuthorChat ??
    createAgentAuthorChat({
      ...(options.authorSessions
        ? { store: options.authorSessions }
        : options.drafts
          ? { store: authorSessionStoreFromDrafts(options.drafts) }
          : {}),
      owner: () => requestOwnerOr(hostOwner),
    });
  const guideChat = options.guideChat ?? createGuideChat();
  const workshopPin = options.workshopPin ?? createWorkshopPinCoordinator();
  const isGitProject =
    options.rootDir !== undefined
      ? findProjectRoot(rootDir) !== null
      : ctx.isGitProject;

  const storeFilesystem = assertStoreFilesystemSupported(ctx.globalHome, {
    env,
    warn: (message) => console.warn(message),
  });

  const bootLog = rootLogger.child({ component: "bootstrap" });
  const startup = createStartupUnwind();

  // One Host per data directory, whatever port or address it binds: take the lock before a restore, a migration
  // or run reconciliation can touch the store. Then own the port. If another Host already has it, listen throws
  // EADDRINUSE and this process exits without changing that Host's runs.
  const hostLock = options.store
    ? undefined
    : await hostBootCall(() => acquireHostLock(ctx.globalHome));
  if (hostLock !== undefined) installHostLockExitHook();
  let boundPort: BoundHostPort | undefined;
  try {
    boundPort = options.listen
      ? await hostBootCall(() => {
          const listen = options.listen!;
          return bindHostPort(listen.host, listen.port);
        })
      : undefined;
  } catch (err) {
    hostLock?.release();
    throw err;
  }
  if (hostLock !== undefined) {
    const address = boundPort?.server.address();
    if (options.listen && address && typeof address !== "string") {
      const host = options.listen.host === "0.0.0.0" || options.listen.host === "::" ? "127.0.0.1" : options.listen.host;
      hostLock.setUrl(`http://${host.includes(":") ? `[${host}]` : host}:${address.port}`);
    }
    boundPort?.server.once("close", () => hostLock.release());
  }
  startup.add(() => hostLock?.release());
  startup.add(() => boundPort?.server.close(() => undefined));

  let serveBlocked: { code: string; reason: string } | undefined;
  let restoreOutcome: BootRestoreOutcome = { status: "none" };
  if (!options.store) {
    restoreOutcome = await hostBootCall(() => applyPendingRestoreAtBoot(ctx.globalHome, hostOwner));
    if (restoreOutcome.status === "blocked") {
      serveBlocked = {
        code: "restore_failed",
        reason: restoreOutcome.reason,
      };
      bootLog.error(
        "restore.blocked",
        `restore.failed: ${restoreOutcome.reason}`,
      );
    } else if (restoreOutcome.status === "failed") {
      serveBlocked = {
        code: "restore_failed",
        reason: restoreOutcome.reason,
      };
      bootLog.error(
        "restore.apply_failed",
        `restore apply failed (attempts=${restoreOutcome.attempts}): ${restoreOutcome.reason}`,
      );
    } else if (restoreOutcome.status === "applied") {
      bootLog.info(
        "restore.applied",
        `restore applied schema_version=${restoreOutcome.result.schema_version}`,
      );
    }
  }

  const telemetryLog = rootLogger.child({ component: "telemetry" });
  const telemetrySnapshot = readTelemetryEnvSnapshot();
  const telemetryConsent = createTelemetryConsent({
    homeDir: ctx.globalHome,
    snapshot: telemetrySnapshot,
  });
  const telemetryForced = telemetryForcedOn(telemetrySnapshot);
  const telemetry = createTelemetryEmitter({
    sink:
      options.telemetrySink ??
      createPostHogTelemetrySink({
        getInstallId: () => telemetryConsent.getState().installId,
        env,
      }),
    consentState: () => {
      if (telemetryForced) return { enabled: true, decision: null };
      if (!telemetryConsent.isTelemetryEnabled()) return { enabled: false, decision: null };
      const state = telemetryConsent.getState();
      return {
        enabled: state.enabled,
        decision: state.decidedAt,
      };
    },
    log: {
      debug(event, msg) {
        telemetryLog.debug(event, msg);
      },
    },
    heartbeatIntervalMs: TELEMETRY_HEARTBEAT_INTERVAL_MS,
  });
  installHostTelemetry(telemetry);
  startup.add(() => {
    telemetry.dispose();
    uninstallHostTelemetry(telemetry);
  });

  const updateServiceDeps: UpdateServiceDeps = {
    homeDir: ctx.globalHome,
    env,
    ...(options.updateFetch ? { fetch: options.updateFetch } : {}),
    ...(options.updateNow ? { now: options.updateNow } : {}),
    ...(options.updateProbe ? { probe: options.updateProbe } : {}),
    ...(options.updateSkipSchedule ? { skipSchedule: true } : {}),
    ...(options.updateLaunch ? { launch: options.updateLaunch } : {}),
    ...(options.updateExecutor ? { executor: options.updateExecutor } : {}),
    ...(options.updateDrainDeadlineMs !== undefined ? { drainDeadlineMs: options.updateDrainDeadlineMs } : {}),
  };
  const updateService =
    options.updateService ?? new UpdateService(updateServiceDeps);
  startup.add(() => updateService.dispose());

  if (serveBlocked !== undefined) {
    telemetry.emit("host_started", hostStartedProperties());
    const runChangeBus = options.runChangeBus ?? createRunChangeBus();
    const mcpStateless = resolveMcpStateless({
      mcpStateless: options.mcpStateless,
    });
    return {
      cwd,
      agentDir,
      rootDir,
      isGitProject,
      runChangeBus,
      mcpStateless,
      providerAuthContext,
      mcpHandler: {
        handle: async () => {},
        close: async () => {},
      },
      stopGcInterval: () => {},
      stopStageHeartbeat: () => {},
      stopScheduleSource: () => {},
      stopGithubPollSource: () => {},
      stopTimerDriver: async () => {},
      stopEmailSource: () => {},
      storeFilesystem,
      serveBlocked,
      telemetry,
      updateService,
      ownerResolver,
      hostOwner,
      oauthSessions,
      modelAccess,
      modelCatalog,
      agentAuthorChat,
      guideChat,
      workshopPin,
      ...(options.drafts ? { drafts: options.drafts } : {}),
      artifacts: createArtifactHostServices(),
      sessionArtifacts,
      consoleLogin,
      workspaceCatalogState,
      starters,
      cardRate,
      ...(hostConfig !== undefined ? { hostConfig } : {}),
      ...(providerBoot !== undefined ? { providerBoot } : {}),
      ...(boundPort !== undefined ? { boundPort } : {}),
    };
  }

  let stopGcInterval: () => void = () => {};
  let stopScheduleSource: () => void = () => {};
  let stopGithubPollSource: () => void = () => {};
  let stopTimerDriver: () => Promise<void> = async () => {};
  let stopEmailSource: () => void = () => {};
  try {
  let rawStore: RunStore;
  /** The artifact store an injected run store's declared deliverables go to, once it is known below. */
  let declaredArtifactStore: ArtifactStorePort | undefined;
  let sqliteConnection: Database.Database | undefined;
  const storeRootDir = options.store
    ? (options.rootDir ?? ctx.globalHome)
    : ctx.globalHome;
  const onRunTerminal: RunTerminalHook = (event) => {
    noteRunTerminal(rawStore, event);
  };
  if (options.store) {
    rawStore = withRevisionStore(options.store, options.revisions);
    sqliteConnection = sqliteConnectionFromStore(rawStore);
    // The SQLite store indexes declared deliverables in writeEnvelope; any other store gets them indexed here.
    if (sqliteConnection === undefined) rawStore = withDeclaredArtifactIndex(rawStore, () => declaredArtifactStore);
    const hookable = rawStore as RunStore & {
      setOnRunTerminal?: (hook: RunTerminalHook) => void;
    };
    hookable.setOnRunTerminal?.(onRunTerminal);
  } else {
    try {
      const created = createRunStoreWithConnection({
        rootDir: ctx.globalHome,
        kind: options.storeKind,
        openerMode: "migrate",
        onRunTerminal,
      });
      rawStore = withRevisionStore(created.store, options.revisions);
      sqliteConnection = created.connection;
    } catch (err) {
      if (isSqliteCorruptError(err)) {
        rethrowAsStoreIntegrityFailed(err);
      }
      throw err;
    }
  }

  if (sqliteConnection !== undefined) {
    try {
      assertStoreQuickCheck(sqliteConnection);
    } catch (err) {
      if (isSqliteCorruptError(err)) {
        rethrowAsStoreIntegrityFailed(err);
      }
      throw err;
    }
    maybeCheckpointResidualWal(storeRootDir, sqliteConnection, {
      log: (event, fields) => {
        bootLog.info(event, event, fields);
      },
    });
  }
  const a2aStore = new A2aStorage(rawStore.a2a, options.blobs ?? defaultA2aBlobStore(storeRootDir));
  const boundBus = isRunStoreWrapped(rawStore)
    ? getRunChangeBusFromWrappedStore(rawStore)
    : undefined;
  if (
    boundBus !== undefined &&
    options.runChangeBus !== undefined &&
    options.runChangeBus !== boundBus
  ) {
    throw new Error(
      "runChangeBus does not match the bus already bound to the provided store",
    );
  }
  const runChangeBus =
    options.runChangeBus ?? boundBus ?? createRunChangeBus();
  const store = wrapRunStoreWithChangeBus(rawStore, runChangeBus);
  const hostRuntime = createHostRuntime({ telemetry, store });
  startup.add(() => hostRuntime.dispose());
  const stageBrowser = options.browser ?? consoleStageBrowserSupport(storedBrowserOwners(store, hostOwner));
  const functionRuntime = createHostFunctionRuntime();
  bindHostFunctionRuntime(rawStore.functions, functionRuntime);
  // Each memory call acts for the request's or run's owner; Host work no request started acts for the Host owner.
  const hostMemories = memoryHostFor(process.env, () => requestOwnerOr(hostOwner), options.memoryStore);
  const ownerRoots = new OwnerRoots({
    hostOwner,
    cwd,
    store,
    ...(options.defaultProjectRoot ? { defaultProjectRoot: options.defaultProjectRoot } : {}),
    hostPlacesFiles: options.fileChoice === false,
  });
  const functionService = new FunctionService({
    store: rawStore.functions,
    rootAccess: (owner, root) => ownerRoots.access(owner, root),
    ...(options.functionDefinitions ? { definitionSource: options.functionDefinitions } : {}),
  });
  // Registered first, so the syncs below reach these roots on a fresh disk.
  await hostBootCall(() => ensureProjectRootsFromEnv(env, store, hostOwner));
  // With functions kept in the store, every owner's own roots get their functions/ files back at start (a fresh disk).
  if (functionService.definitionSource === "store") {
    const roots: Array<{ owner: OwnerScope; root: string }> = [{ owner: hostOwner, root: defaultAgentProjectRoot(cwd) }];
    for (const { owner, row } of await hostBootCall(() => store.listRegisteredProjectsAllOwners())) roots.push({ owner, root: row });
    for (const { owner, root } of roots) {
      await runWithOwner(owner, () => functionService.list(root)).catch(() => undefined);
    }
  }
  const catalogDefinitionsEnabled =
    options.pipelineDefinitions === "store" ||
    options.taskDefinitions === "store" ||
    options.triggerDefinitions === "store" ||
    options.evalDefinitions === "store";
  const catalogStore =
    options.catalogStore ??
    (catalogDefinitionsEnabled
      ? sqliteConnection !== undefined
        ? new SqliteCatalogDefinitionStore(sqliteConnection)
        : new MemoryCatalogDefinitionStore()
      : undefined);
  const catalogDefinitions =
    catalogStore !== undefined
      ? new CatalogDefinitionService({
          store: catalogStore,
          pipelineDefinitions: options.pipelineDefinitions ?? "files",
          taskDefinitions: options.taskDefinitions ?? "files",
          triggerDefinitions: options.triggerDefinitions ?? "files",
          evalDefinitions: options.evalDefinitions ?? "files",
          rootAccess: (owner, root) => ownerRoots.access(owner, root),
        })
      : undefined;
  if (catalogDefinitions?.enabled) {
    const roots: Array<{ owner: OwnerScope; root: string }> = [{ owner: hostOwner, root: defaultAgentProjectRoot(cwd) }];
    for (const { owner, row } of await hostBootCall(() => store.listRegisteredProjectsAllOwners())) roots.push({ owner, root: row });
    roots.push({ owner: hostOwner, root: workspaceCatalogPath() });
    for (const { owner, root } of roots) {
      await catalogDefinitions.sync(owner, root).catch((error: unknown) => {
        console.error(`catalog definition sync failed for ${root}`, error);
      });
    }
  }
  const functionInvoker = createFunctionInvoker({ store: rawStore.functions, service: functionService, hostRuntime: functionRuntime });
  const artifactStore = options.artifactStore ?? artifactStoreFromStore(rawStore) ?? memoryArtifactStore(bootLog);
  declaredArtifactStore = artifactStore;
  // An injected agent store wins; with neither it nor SQLite the Host has no agents (routes answer 503).
  const agentStore =
    options.agentStore ?? (sqliteConnection !== undefined ? new SqliteAgentStore(sqliteConnection) : undefined);
  const artifacts = createArtifactHostServices({
    functions: functionInvoker,
    store: artifactStore,
    ...(agentStore !== undefined ? { agents: agentStore } : {}),
  });
  rawStore.setArtifactStore?.(artifactStore);
  try {
    await artifacts.refresh.recoverRefreshingArtifacts(artifactStore, hostOwner);
  } catch (error) {
    bootLog.error(
      "artifact.refresh_recover",
      `artifact refresh recovery failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  // The search index and its repair are the SQLite artifact store's; an injected artifact store keeps its own.
  if (sqliteConnection !== undefined && options.artifactStore === undefined) {
    try {
      ensureArtifactSearchIndex(sqliteConnection);
      await hostBootCall(() =>
        repairArtifactSearchOnHostStart(sqliteConnection, (runId) =>
          store.getWorkspaceDir(runId),
        ),
      );
    } catch (error) {
      bootLog.error(
        "artifact.search.repair",
        `artifact search repair failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  const workspaceCatalog = workspaceCatalogState.ensure(ctx.globalHome);
  rawStore.setArtifactRefresh?.(artifacts.refresh);
  if (!workspaceCatalog.ok) {
    bootLog.warn(
      "workspace.provision_failed",
      workspaceCatalog.reason ?? "unknown",
    );
  }
  const inboundEvents: InboundEventStore =
    options.inboundEvents ??
    (sqliteConnection ? new SqliteInboundEventStore(sqliteConnection) : new MemoryInboundEventStore());
  const launcherSlot: { current?: StageProcessLauncher } = {};
  // Each owner has its own connections and secrets; the Host owner keeps today's file and environment.
  // With `channel_connections` off the Host reads no connection: nothing is health-checked, sent or listened on.
  const channels = isCapabilityDisabledByHost("channel_connections", env)
    ? undefined
    : new OwnerChannelServices({
        hostOwner,
        cwd,
        secretSource,
        onReload: () => launcherSlot.current?.reloadChannelHosts(),
        onStop: async () => { await launcherSlot.current?.stopChannelHosts(); },
      });
  const manager = new RunManager({
    agent: options.agent,
    cwd,
    projectRoot: rootDir,
    isGitProject,
    store,
    ...(options.runEvents ? { runEvents: options.runEvents } : {}),
    ...(options.stageProcessLauncher
      ? {
          stageProcessLauncher: options.stageProcessLauncher,
          executionMode: "process" as const,
        }
      : {
          stageProcessLauncher: (launcherSlot.current = new StageProcessLauncher({
            emailHost,
            artifacts,
            ...(options.builtinTools !== undefined ? { builtinTools: options.builtinTools } : {}),
            ...(options.memoryStore ? { memories: options.memoryStore } : {}),
            ...(functionInvoker ? { functionInvoker } : {}),
            ...(channels ? { channelHost: (owner: OwnerScope) => channels.hostFor(owner) } : {}),
          })),
        }),
    maxConcurrent:
      options.maxConcurrent ??
      (hostConfig?.maxConcurrentRunsExplicit
        ? hostConfig.maxConcurrentRuns
        : undefined),
    maxQueued: hostConfig?.maxQueued,
    maxConcurrentPerProject: hostConfig?.maxConcurrentRunsPerProject,
    callerQuotas: Object.fromEntries(
      Object.entries(hostConfig?.callers ?? {}).map(([id, cfg]) => [
        id,
        cfg.maxConcurrent,
      ]),
    ),
    operatorCatalog: { cwd, agentDir },
    a2aStore,
    browser: stageBrowser,
    entryOwner: hostOwner,
    artifacts,
    ...(options.memoryStore ? { memories: options.memoryStore } : {}),
    emailHost,
    ...(channels ? { channelHost: (owner: OwnerScope) => channels.hostFor(owner) } : {}),
    inboundEvents: () => inboundEvents,
    ...(catalogDefinitions?.enabled
      ? { syncCatalog: (owner: OwnerScope, projectRoot: string) => catalogDefinitions.sync(owner, projectRoot) }
      : {}),
  });
  manager.onShutdown(() => {
    stopArtifactSearchRepair();
  });
  startup.add(() => stopArtifactSearchRepair());
  await hostBootCall(() => manager.attachWaitingStages());
  await hostBootCall(() => manager.reconcileOrphanedStages());
  // Profile locks and browser sessions are machine-wide; their runs are judged live against this Host's run store.
  // Only a Host that opened the local store owns them. A Host on an injected store cannot see the local Host's
  // runs, so it would take a live session or lock for an orphan.
  if (options.store === undefined) {
    await hostBootCall(() => manager.sweepBrowserSessions().catch(() => undefined));
  }
  await hostBootCall(() => manager.autoResumeInterruptedStages());
  await hostBootCall(() => manager.resumeNextEngineRuns());
  await hostBootCall(() => manager.resumeStalledSchedules());
  await hostBootCall(() => manager.reenqueuePersistedQueuedRuns());
  const evalLog = rootLogger.child({ component: "evals" });
  const evalStageRunner = createStageCaseRunner({ manager, store });
  const operatorHostSlot: { current?: OperatorAgentHost } = {};
  const evalAgentRunner = createAgentCaseRunner({
    host: () => agentHost,
    loadPrices: createJudgePriceLoader(modelAccess, hostOwner),
  });
  const evalInternalRunner = createInternalAgentCaseRunner({ host: () => operatorHostSlot.current });
  const evalRunner = createEvalCaseRunner({ stage: evalStageRunner, agent: evalAgentRunner, internalAgent: evalInternalRunner });
  const evalTokens = new RunTokenRegistry();
  let evalCallbackBase = "";
  const evalRunManager = new EvalRunManager({
    store,
    stageRunner: evalRunner,
    agents: () => agentHost?.service,
    internalAgents: () =>
      operatorHostSlot.current && internalAgentsVisible()
        ? describeInternalAgents(operatorHostSlot.current).map(({ id, title, playbook, tools }) => ({ id, title, playbook, tools }))
        : [],
    engines: (name, engineOptions) =>
      getEngine(
        name,
        name === EVAL_DEFAULT_ENGINE
          ? {
              tokens: evalTokens,
              callbackUrl: () => `${evalCallbackBase}/api/evals/internal/run-case`,
              home: ctx.globalHome,
              loadJudgePrices: createJudgePriceLoader(modelAccess, hostOwner),
              ...(engineOptions as Record<string, unknown> | undefined),
            }
          : engineOptions,
      ),
    stageflowVersion: PACKAGE_VERSION,
    workDirRoot: path.join(ctx.globalHome, "eval-runs"),
    logger: {
      info: (event, msg) => evalLog.info(event, msg),
      warn: (event, msg) => evalLog.warn(event, msg),
      error: (event, msg) => evalLog.error(event, msg),
    },
  });
  const recoveredEvalRuns = await hostBootCall(() =>
    evalRunManager.recoverOnBoot().catch((err: unknown): string[] => {
      evalLog.warn("eval.recover_failed", err instanceof Error ? err.message : String(err));
      return [];
    }),
  );
  const evalServices: EvalInternalServices = {
    tokens: evalTokens,
    runner: evalRunner,
    isRunning: (evalRunId) => evalRunManager.isExecuting(evalRunId),
  };
  const setEvalCallbackBase = (baseUrl: string): void => {
    evalCallbackBase = baseUrl.replace(/\/+$/, "");
  };
  await hostBootCall(() => warnDurableRootDiskIfNeeded(ctx.globalHome, { env }));
  const gcInterval = startPeriodicRunGc(manager, gcIntervalMsFromEnv(env));
  stopGcInterval = () => {
    if (gcInterval !== undefined) clearInterval(gcInterval);
  };
  startup.add(() => stopGcInterval());
  const stopStageHeartbeat = startStageHeartbeat({
    intervalMs: resolveStageHeartbeatMs(env),
    store,
    activeRuns: () => manager.getRunIdsWithLiveStages(),
    logger: rootLogger,
  });
  startup.add(() => stopStageHeartbeat());

  const timerStore =
    options.timerStore ?? (sqliteConnection ? new SqliteTimerStore(sqliteConnection) : new MemoryTimerStore());
  let timerDriver: ReturnType<typeof createLocalTimerDriver> | undefined;
  const pokeTimers = (): void => timerDriver?.poke();
  const hostTimers: HostTimers = { store: timerStore, poke: pokeTimers, agentSchedule: {} };
  // Each owner's schedule, GitHub poll and email triggers fire in its own scope, from the roots it owns. A trigger in
  // a shared catalog root is nobody's, so it fires only when an owner fires it by hand.
  const triggerOwners = () => ownerRoots.owners();
  const ownsTriggerRoot = (owner: OwnerScope) => (root: string) => ownerRoots.owns(owner, root);
  const triggerSecretsFor = (owner: OwnerScope) => new ChannelSecretStore(secretSource, owner);
  const scheduleSource = new OwnerTriggerSources({
    owners: triggerOwners,
    logError: (message) => bootLog.error("trigger.schedule_source_failed", message),
    make: (owner) =>
      new ScheduleSource({
        store,
        cwd,
        intervalMs: triggerTickIntervalMsFromEnv(env),
        timers: timerStore,
        owner,
        ownsRoot: ownsTriggerRoot(owner),
        poke: pokeTimers,
        logError: (message) => bootLog.error("trigger.schedule_source_failed", message),
      }),
  });
  const onTriggerFire = async (event: TriggerFireEvent) => {
    try {
      // The source names the trigger's owner; the resolver is asked only by a source that names none.
      const owner =
        event.owner ??
        (await resolveOwnerOrThrow(ownerResolver, {
          surface: "trigger",
          callerId: null,
          triggerId: event.triggerId,
        }));
      const result = await fireTrigger(event.triggerId, store, manager, {
        cwd,
        task: event.task,
        ...(event.project_root !== undefined
          ? { project_root: event.project_root }
          : {}),
        owner,
      });
      if (!result.ok) {
        bootLog.error(
          "trigger.fire_failed",
          `trigger "${event.triggerId}" fire failed: ${result.reason}`,
        );
      }
    } catch (err) {
      bootLog.error(
        "trigger.fire_failed",
        `trigger "${event.triggerId}" fire threw: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  };
  await hostBootCall(() => scheduleSource.start(onTriggerFire));
  stopScheduleSource = () => {
    void scheduleSource.stop();
  };
  startup.add(() => stopScheduleSource());

  const githubPollSource = new OwnerTriggerSources({
    owners: triggerOwners,
    logError: (message) => bootLog.error("trigger.github_poll_source_failed", message),
    make: (owner) =>
      new GithubPollSource({
        store,
        cwd,
        intervalMs: githubPollIntervalMsFromEnv(env),
        timers: timerStore,
        owner,
        ownsRoot: ownsTriggerRoot(owner),
        poke: pokeTimers,
        secrets: triggerSecretsFor(owner),
        logError: (message) => bootLog.error("trigger.github_poll_source_failed", message),
      }),
  });
  // With GitHub polling switched off the Host polls no saved trigger; the triggers stay on disk.
  if (!isCapabilityDisabledByHost("github_polling", env)) {
    await hostBootCall(() => githubPollSource.start(onTriggerFire));
  }
  stopGithubPollSource = () => {
    void githubPollSource.stop();
  };
  startup.add(() => stopGithubPollSource());

  const emailSource = new OwnerTriggerSources({
    owners: triggerOwners,
    logError: (message) => bootLog.error("trigger.email_source_failed", message),
    make: (owner) =>
      new EmailSource({
        store,
        owner,
        ownsRoot: ownsTriggerRoot(owner),
        cwd,
        secrets: triggerSecretsFor(owner),
        logError: (message) => bootLog.error("trigger.email_source_failed", message),
      }),
  });
  // Schedule triggers, GitHub polls and agent schedules run on durable timers. The driver starts
  // last so every handler's source already has its fire callback.
  // A reconcile timer also reads the owner list again, so an owner that registers its first root gets its sources.
  const refreshTriggerOwners = Effect.promise(() =>
    Promise.all([scheduleSource.refresh(), githubPollSource.refresh(), emailSource.refresh()]).then(() => undefined),
  );
  const reconcileHandlers: Record<string, TimerHandler> = {
    schedule: (timer) =>
      refreshTriggerOwners.pipe(Effect.andThen(() => scheduleSource.forTimer(timer)?.reconcile() ?? Effect.void)),
    github_poll: (timer) =>
      refreshTriggerOwners.pipe(Effect.andThen(() => githubPollSource.forTimer(timer)?.reconcile() ?? Effect.void)),
    agent_schedule: (timer) => (hostTimers.agentSchedule.reconcile ?? noopTimerHandler)(timer),
  };
  timerDriver = createLocalTimerDriver({
    store: timerStore,
    runStore: store,
    handlers: {
      "trigger.schedule": (timer) => scheduleSource.forTimer(timer)?.fire(timer) ?? Effect.void,
      "trigger.github_poll": (timer) => githubPollSource.forTimer(timer)?.poll(timer) ?? Effect.void,
      "trigger.reconcile": (timer) => {
        const source = (timer.payload as { source?: string } | null)?.source;
        return (source !== undefined ? reconcileHandlers[source] : undefined)?.(timer) ?? Effect.void;
      },
      "agent.schedule": (timer) => (hostTimers.agentSchedule.fire ?? noopTimerHandler)(timer),
    },
    logError: (message) => bootLog.error("timer.failed", message),
  });
  await hostBootCall(() => timerDriver!.start());
  const startedTimerDriver = timerDriver;
  stopTimerDriver = () => startedTimerDriver.stop();
  startup.add(() => stopTimerDriver());


  // With inbound email switched off the Host watches no mailbox and fires no email trigger.
  const inboundEmail = isCapabilityEnabled("inbound_email", env);
  if (inboundEmail) await hostBootCall(() => emailSource.start(onTriggerFire));
  // An injected run store without SQLite keeps trigger state off disk too.
  let ownedTriggerStore: ReturnType<typeof openHostEmailTriggerStore> | undefined;
  const triggerStore: EmailTriggerStorePort =
    options.emailTriggerStore ??
    (options.store !== undefined && sqliteConnection === undefined
      ? new MemoryEmailTriggerStore()
      : (ownedTriggerStore = openHostEmailTriggerStore(ctx.globalHome, rootDir, hostOwner)));
  const emailTriggers = new EmailTriggers({
    triggerStore,
    owner: hostOwner,
    ownerResolver,
    cwd: rootDir,
    accounts: emailHost.accounts,
    mailbox: emailHost.mailbox,
    manager,
    store,
    queue: options.emailTriggerQueue,
  });
  let stoppingEmail: Promise<void> | undefined;
  const stopAccountEmail = (): Promise<void> => stoppingEmail ??= Promise.all([emailTriggers.stop(), emailHost.stop()]).then(() => ownedTriggerStore?.close());
  if (inboundEmail) void emailTriggers.recover().catch(() => undefined);
  try {
    if (inboundEmail) {
      await hostBootCall(() =>
        emailHost.mailbox.start((event) => emailTriggers.accept(event)),
      );
    }
  } catch (error) {
    await Promise.all([stopAccountEmail(), emailSource.stop(), scheduleSource.stop(), githubPollSource.stop()]);
    throw error;
  }
  // Resolve the connected-provider list and the default model once at boot so sync callers see the catalog's answer.
  void modelCatalog
    .defaultModel()
    .catch((error) => bootLog.warn("models.catalog_warm_failed", String(error)));
  if (workspaceCatalog.ok) {
    void starters.whenConnected({ cwd, workspacePath: workspaceCatalog.path, catalog: modelCatalog }).catch((error) =>
      bootLog.warn("workspace.starters_failed", String(error)),
    );
  }
  // Managed consumer identity, one per owner. A `consumerAuthorization` given in its place serves the Host owner only.
  // With `consumer_identity` off neither is used, so anything that needs a verified person is refused.
  const identityOn = !isCapabilityDisabledByHost("consumer_identity", env);
  const injectedAuthorization = identityOn ? options.consumerAuthorization : undefined;
  const consumerIdentity = !identityOn || options.consumerAuthorization
    ? undefined
    : new OwnerConsumerIdentities({
        hostOwner,
        homeDir: ctx.globalHome,
        secretSource,
        ...((options.env ?? process.env).STAGEFLOW_WORKSPACE_ID ? { workspaceId: (options.env ?? process.env).STAGEFLOW_WORKSPACE_ID! } : {}),
        allowLoopback: (options.env ?? process.env).STAGEFLOW_IDENTITY_ALLOW_LOOPBACK === "1",
        ...(options.identityStores ? { stores: options.identityStores } : {}),
      });
  consumerIdentity?.init();
  // With injected identity stores, read every owner's saved settings now, so identity is on from the first request.
  if (consumerIdentity && options.identityStores) await hostBootCall(async () => consumerIdentity.load(await ownerRoots.owners()));
  const sandboxAdvertised = { origins: [] as string[], cardsReachable: false };
  // Only roots their owner owns are served: another owner's root, or a root two owners registered, is left out.
  const agentRoots = ownerRoots.ownedRoots(
    options.agentRoots ??
      catalogAgentRoots({ hostOwner, cwd, registered: () => store.listRegisteredProjectsAllOwners() }),
  );
  const agentHost =
    agentStore !== undefined
      ? await createAgentHostContext({
          hostOwner,
          agentRoots,
          ownerRoots,
          generatedSlugsOnly: options.webChat?.generatedSlugsOnly === true || env.STAGEFLOW_WEB_CHAT_GENERATED_SLUGS === "1",
          ...(options.agentDefinitions ? { agentDefinitions: options.agentDefinitions } : {}),
          // An injected agent store holds every conversation: no transcript file is kept on the Host's disk.
          ...(options.agentStore !== undefined ? { piSessionFiles: false } : {}),
          sandboxAdvertised,
          ...(injectedAuthorization ? { consumerAuthorization: injectedAuthorization } : {}),
          ...(consumerIdentity ? { consumerAuthorizationSource: (owner: OwnerScope) => consumerIdentity.current(owner) } : {}),
          cwd,
          agentDir,
          agentStore,
          ...(options.memoryStore ? { memoryStore: options.memoryStore } : {}),
          functions: functionInvoker,
          ...(channels ? { channels, channelHostFor: (owner: OwnerScope) => channels.hostFor(owner) } : {}),
          revisions: store.revisions,
          inboundEvents,
          modelCatalog,
          // Only injected model access: without it the agent runtime opens the local one and requires auth.json.
          ...(options.modelAccess !== undefined ? { modelAccess: options.modelAccess } : {}),
          ...(hostConfig !== undefined ? { openRouterMaxTokens: hostConfig.openRouterMaxTokens } : {}),
          artifacts,
          sessionArtifacts,
          cardRate,
          ...(options.agentConversationBackend ? { backend: options.agentConversationBackend } : {}),
          listenOnChannels: process.env.STAGEFLOW_AGENT_CHANNEL_LISTENERS !== "0",
          toolkitDeps: {
            manager,
            store,
            ownerRoots,
            agentDir,
            projectRoot: rootDir,
            ...(channels ? { channels } : {}),
            memories: hostMemories,
            evalRunManager,
            ...(providerAuthContext ? { providerAuthContext } : {}),
            ...(providerBoot !== undefined ? { providerBoot } : {}),
            ...(functionService ? { functionService } : {}),
            ...(functionInvoker ? { functionInvoker } : {}),
            ...(catalogDefinitions ? { catalogDefinitions } : {}),
            cardRate,
            artifacts,
          },
        })
      : undefined;
  stopEmailSource = () => {
    void agentHost?.stop();
    void emailSource.stop();
    void stopAccountEmail();
    void channels?.stop();
  };
  startup.add(() => stopEmailSource());
  if (agentHost) void evalRunManager.sweepAgentSessions(recoveredEvalRuns);
  const preflightHost = {
    homeDir: ctx.globalHome,
    owner: hostOwner,
    cwd,
    store,
    manager,
    evalRunManager,
    agentHost: () => agentHost,
    agentAuthorChat,
    guideChat,
    probe:
      options.updateProbe ?? (() => probeInstallEnvironmentFromProcess({ env })),
    updateInProgress: () => updateService.isUpdateInProgress(),
  };
  updateService.configureApply({
    drain: options.updateDrain ?? drainFromRunManager(manager),
    store,
  });
  updateService.configurePreflight({
    signals: createLivePreflightSignals(preflightHost),
    readers: createLivePreflightReaders(preflightHost),
  });
  const mcpStateless = resolveMcpStateless({
    mcpStateless: options.mcpStateless,
  });
  const mcpHandler = createMcpHttpHandler(
    {
      manager,
      store,
      cwd,
      agentDir,
      runChangeBus,
      providerAuthContext,
      ownerRoots,
      projectRoot: rootDir,
      evalRunManager,
      ...(channels ? { channels } : {}),
      memories: hostMemories,
      modelCatalog,
      ...(agentHost
        ? {
            agentService: agentHost.service,
            agentChat: agentHost.chat,
            agentConversationBackend: agentHost.backend,
          }
        : {}),
      ...(functionService ? { functionService } : {}),
      ...(functionInvoker ? { functionInvoker } : {}),
      ...(catalogDefinitions ? { catalogDefinitions } : {}),
      ...(providerBoot !== undefined ? { providerBoot } : {}),
      artifacts,
      cardRate,
    },
    { mcpStateless },
  );
  // With `a2a` off no endpoint is opened and no configuration is read; the saved one is left as it is.
  const openA2a = async () => {
    const a2aSecrets = new ChannelSecretStore(secretSource, hostOwner);
    const a2aConfig = a2aConfigDocument({
      owner: hostOwner,
      hostOwner,
      rootDir,
      file: () => resolveA2aConfigPath(rootDir),
    });
    const a2a = await hostBootCall(() =>
      createA2aHost(
        {
          manager,
          runStore: store,
          rootDir: storeRootDir,
          a2aStore,
          ownerResolver,
        },
        a2aConfig,
        process.env,
        a2aSecrets,
      ),
    );
    const a2aManagement = new A2aManagement({
      host: a2a,
      secrets: a2aSecrets,
      store,
      owner: hostOwner,
      env: process.env,
      config: a2aConfig,
    });
    // Every other owner serves its own A2A endpoint, at /a2a-owners/<key>/, from its own configuration and secrets.
    const a2aEndpoints = new OwnerA2aEndpoints({
      hostOwner,
      hostEndpoint: { host: a2a, management: a2aManagement },
      homeDir: ctx.globalHome,
      rootDir,
      runtime: { manager, runStore: store, rootDir: storeRootDir, ...(a2aStore ? { a2aStore } : {}) },
      store,
      secretSource,
      env: process.env,
      owners: () => ownerRoots.owners(),
    });
    await hostBootCall(() => a2aEndpoints.start());
    return { a2a, a2aManagement, a2aEndpoints };
  };
  const a2aHosts = isCapabilityDisabledByHost("a2a", env) ? undefined : await openA2a();
  const started = {
    ...a2aHosts,
    cwd,
    agentDir,
    rootDir,
    isGitProject,
    store,
    manager,
    evalRunManager,
    evalServices,
    setEvalCallbackBase,
    runChangeBus,
    runtime: hostRuntime,
    mcpStateless,
    providerAuthContext,
    mcpHandler,
    ...(hostConfig !== undefined ? { hostConfig } : {}),
    ...(providerBoot !== undefined ? { providerBoot } : {}),
    ...(gcInterval !== undefined ? { gcInterval } : {}),
    stopGcInterval,
    stopStageHeartbeat,
    stopScheduleSource,
    stopGithubPollSource,
    stopTimerDriver,
    timers: hostTimers,
    stopEmailSource,
    email: { ...emailHost, triggers: emailTriggers, stop: stopAccountEmail },
    ...(channels ? { channels } : {}),
    secretSource,
    // Trigger routes read and write the secrets of the request's owner (a webhook, those of the trigger's owner).
    secrets: new ChannelSecretStore(secretSource, () => requestOwnerOr(hostOwner)),
    inboundEvents,
    // Saved logins of the request's owner (the scope its runs' stages use); none when the operator switched browser sessions off.
    ...(isCapabilityDisabledByHost("browser_sessions")
      ? {}
      : {
          browserProfiles: createOwnerProfileCatalog(
            (scope) =>
              createHostProfileCatalog({
                support: stageBrowser,
                scope,
                isRunLive: createRunLiveness(store),
                pinnedByConfig: new Set(Object.keys(hostConfig?.browserProfileHosts ?? {})),
              }),
            () => requestOwnerOr(hostOwner).id,
          ),
        }),
    memories: hostMemories,
    storeFilesystem,
    workspaceCatalog,
    ...(agentHost ? { agentHost } : {}),
    agentRoots,
    ownerRoots,
    ...(functionService ? { functionService } : {}),
    ...(functionInvoker ? { functionInvoker } : {}),
    ...(catalogDefinitions ? { catalogDefinitions } : {}),
    ...(consumerIdentity ? { consumerIdentity } : {}),
    sandboxAdvertised,
    operatorHostSlot,
    ...(boundPort !== undefined ? { boundPort } : {}),
    telemetry,
    updateService,
    ownerResolver,
    hostOwner,
    oauthSessions,
    modelAccess,
    modelCatalog,
    agentAuthorChat,
    guideChat,
    workshopPin,
    ...(options.drafts ? { drafts: options.drafts } : {}),
    artifacts,
    sessionArtifacts,
    consoleLogin,
    workspaceCatalogState,
    starters,
    cardRate,
  };
  telemetry.emit("host_started", hostStartedProperties());
  return started;
  } catch (err) {
    startup.unwind(err);
    throw err;
  }
}
