import { agentProjectKey } from "./store.js";
import type { MemoryStorePort } from "../memory/store.js";
import type { ChannelService } from "../channels/service.js";
import { listSkills } from "../config/listSkills.js";
import { listProjectMcpCatalog } from "../config/resolveStageMcpServers.js";
import type { ChannelHost } from "../channels/host.js";
import { channelIdentity } from "./communications/identity.js";
import { OwnerCommunications } from "./communications/ownerCommunications.js";
import { AgentChatController } from "./chatTurn.js";
import { otlpSinkFromEnv, type OtlpSink } from "./otlpSink.js";
import type { ContactInfo } from "../channels/types.js";
import type { McpToolDeps } from "../mcp/deps.js";
import { consoleUrl } from "../mcp/writeTarget.js";
import { catalogRootsForArtifacts } from "../artifacts/projectScope.js";
import { publishSessionArtifact } from "../artifacts/sessionPublish.js";
import { createArtifactHostServices, type ArtifactHostServices } from "../artifacts/bindingQuery.js";
import { sameOwner, type OwnerScope } from "../owner/ownerScope.js";
import { sqliteArtifactStore } from "../runstore/sqlite/artifactStore.js";
import { createSessionArtifactScope, purgeSessionArtifacts, type SessionArtifactScope } from "../artifacts/sessionScope.js";
import { createUiEventHandler, loadChatArtifact, validateChatBindingArgs, type UiEventHandler } from "./uiEvents.js";
import { artifactPublishStores } from "../runstore/createStore.js";
import { buildToolkit, type ToolkitTool } from "../toolkit/index.js";
import { createPiAgentRuntime } from "./runtime/piRuntime.js";
import { agentSessionCards } from "./sessionCards.js";
import { AgentService, type AgentEnvironment } from "./service.js";
import type { ConversationBackend } from "./sessions.js";
import { ModelCatalog } from "../models/catalog.js";
import type { ModelAccess } from "../models/modelAccess.js";
import { EvalGateRegistry } from "./evalGate.js";
import { EvalConsumerRegistry } from "../evals/consumer/evalConsumerRegistry.js";
import { defaultAgentProjectRoot, type AgentRootsSource } from "./projectRoot.js";
import type { OwnerRoots } from "./ownerRoots.js";
import { PublicWebChat } from "./webChat/publicChat.js";
import type { FunctionInvoker } from "../functions/invoke.js";
import { SqliteInboundEventStore } from "../runstore/sqlite/inboundEventStore.js";
import { SqliteRevisionStore } from "../runstore/sqlite/revisionStore.js";
import { SqliteAgentStore } from "../runstore/sqlite/agentStore.js";
import type { AgentStorePort } from "./storePort.js";
import { requestOwnerOr } from "../owner/context.js";
import { isCapabilityDisabledByHost } from "../server/hostCapabilities.js";

export type AgentHostContext = {
  service: AgentService;
  /** The agent store the service reads and writes: the injected one, or the SQLite one on the Host's connection. */
  store: AgentStorePort;
  /** Every owner's agent channels: inbound webhooks and listeners, reply delivery. */
  communications: OwnerCommunications;
  publicChat: PublicWebChat;
  chat: AgentChatController;
  /** Chat artifact actions: read-only binding, user message, or a gated tool call. */
  uiEvents: UiEventHandler;
  /** Eval tool gates by session id; the eval runner registers a gate for each eval session it opens. */
  evalGates: EvalGateRegistry;
  /** Fixture consumer bindings for eval leakage runs. */
  evalConsumers: EvalConsumerRegistry;
  backend: ConversationBackend;
  /** How people reach a connection of the request's owner (the number to text), cached for a minute. */
  channelContact(connectionId: string): Promise<{ provider: string; contact: ContactInfo } | undefined>;
  /** Stop what the Host started for agents (listeners). */
  stop(): Promise<void>;
};

/** Read-only lookups the editor warnings use: `.mcp.json`, skills, and channel connections. */
export function createAgentEnvironment(options: {
  owner: OwnerScope;
  agentDir: string;
  cwd: string;
  channels?: Pick<ChannelService, "list">;
  channelHost?: () => ChannelHost | undefined | Promise<ChannelHost | undefined>;
  modelCatalog?: Pick<ModelCatalog, "snapshot" | "defaultModel">;
}): AgentEnvironment {
  const modelCatalog = options.modelCatalog ?? new ModelCatalog({ cwd: options.cwd, owner: options.owner });
  return {
    async mcpServerNames(projectRoot) {
      const catalog = await listProjectMcpCatalog(projectRoot);
      return catalog.status === "ok" ? catalog.servers.map((server) => server.name) : [];
    },
    async skillNames(projectRoot) {
      const catalog = await listSkills({ cwd: projectRoot, agentDir: options.agentDir });
      return catalog.skills.map((skill) => skill.name);
    },
    async modelInfo(id) {
      const snapshot = await modelCatalog.snapshot().catch(() => undefined);
      if (!snapshot || snapshot.providers.length === 0) return undefined;
      const model = snapshot.providers.flatMap((provider) => provider.models).find((entry) => entry.id === id);
      return { known: model !== undefined, nativeTools: model?.nativeTools ?? false };
    },
    async connectionIdentity(connectionId) {
      try {
        const host = await (await options.channelHost?.())?.open();
        const connection = await host?.registry.resolve(connectionId, false);
        if (!connection) return undefined;
        return channelIdentity({ id: connection.id, provider: connection.provider, config: connection.config, credential: connection.credential ? { secrets: connection.credential.secrets } : undefined });
      } catch {
        return undefined;
      }
    },
    async connectionIds() {
      if (!options.channels) return undefined;
      return (await options.channels.list()).connections.map((connection) => connection.id);
    },
  };
}

/**
 * Agent runtime for one Host. Agent state lives in `agentStore` when given (an embedded Host), else in the Host's
 * SQLite connection (migration 013). Without a connection, every store must be given: nothing falls back to SQLite.
 * Turns left running by a previous process are failed here, since nothing can resume them.
 */
export async function createAgentHostContext(options: {
  /** The agent roots public web chat looks slugs up in (`catalogAgentRoots` unless an embedding Host gives its own). */
  agentRoots: AgentRootsSource;
  hostOwner: OwnerScope;
  /** Which owner each project root's agent files belong to. Absent: every root is open to every owner. */
  ownerRoots?: OwnerRoots;
  /** The Host mints every web chat link; supplied ones are refused (`AgentService` `generatedSlugsOnly`). */
  generatedSlugsOnly?: boolean;
  /** Keep Pi session transcript files under `$STAGEFLOW_HOME` (`PiRuntimeOptions.sessionFiles`). Default true. */
  piSessionFiles?: boolean;
  /** Where agent definitions live (`AgentService` `definitionSource`). Default `files`. */
  agentDefinitions?: import("./service.js").AgentDefinitionSource;
  consumerAuthorization?: import("../identity/authorization.js").ConsumerAuthorization;
  /**
   * The consumer identity of an owner, looked up on every request (for the request's owner), so identity can be
   * switched on or off without rebuilding the Host. `consumerAuthorization` given alone serves the Host owner only.
   */
  consumerAuthorizationSource?: (owner: OwnerScope) => import("../identity/authorization.js").ConsumerAuthorization | undefined;
  cwd: string;
  agentDir: string;
  /** The Host's SQLite connection: the default for every store below that is not given. */
  connection?: ConstructorParameters<typeof SqliteAgentStore>[0];
  /** The Host's agent store. Default: the SQLite one on `connection`. */
  agentStore?: AgentStorePort;
  /** The Host's function invoker and service. */
  functions: FunctionInvoker;
  /** The request owner's channel service (connection ids and identities for the editor). */
  channels?: Pick<ChannelService, "list" | "lazyHost">;
  /** The channel host of an owner's connections, for its agents' webhooks, listeners and replies. Default: `channels.lazyHost()`. */
  channelHostFor?: (owner: OwnerScope) => import("../channels/host.js").ChannelHost | undefined;
  /** The Host's revision store, for agent channels. Default: the SQLite one on `connection`. */
  revisions?: Pick<import("../catalog/revisionStore.js").RevisionStore, "getChannel">;
  /** The Host's webhook and delivery dedupe. Default: the SQLite one on `connection`. */
  inboundEvents?: import("../inbound/inboundEventStore.js").InboundEventStore;
  backend?: ConversationBackend;
  environment?: AgentEnvironment;
  otlpSink?: OtlpSink | undefined;
  /** Host-owned model catalog; agents and the editor share it. */
  modelCatalog?: ModelCatalog;
  /** Model access a Host injected, for agent turns and judge calls. Absent: the local one, which needs auth.json. */
  modelAccess?: ModelAccess;
  /** OpenRouter session output cap. Default: Host env, else 32768. `0` leaves Pi's catalog limit. */
  openRouterMaxTokens?: number;
  /** Host-owned artifact refresh, query budgets, catalog, program validation and artifact store. Default store: the SQLite one on `connection`. */
  artifacts?: ArtifactHostServices;
  /** The Host's memories, for the memories an agent attaches. Default: the folders under `$STAGEFLOW_HOME`. */
  memoryStore?: MemoryStorePort;
  /** Host-owned session artifact rate limit. */
  sessionArtifacts?: SessionArtifactScope;
  /** Host-owned card rate limit. */
  cardRate?: import("../genui/budget.js").CardRateLimiter;
  /** Host services the Stageflow tools need; agent services are added here. Without it agents get no Stageflow tools. */
  /** Hold streams open to AgentMail and iMessage for agents linked to them. Only a running Host does this. */
  listenOnChannels?: boolean;
  /** Filled once the sandbox listener starts; `cardsReachable` says whether visitors can reach it (see htmlCardsReachable). */
  sandboxAdvertised?: { origins: string[]; cardsReachable: boolean };
  toolkitDeps?: Pick<
    McpToolDeps,
    | "manager"
    | "store"
    | "ownerRoots"
    | "agentDir"
    | "providerAuthContext"
    | "projectRoot"
    | "providerBoot"
    | "channels"
    | "memories"
    | "evalRunManager"
    | "functionService"
    | "functionInvoker"
    | "artifacts"
    | "cardRate"
  >;
}): Promise<AgentHostContext> {
  // Artifacts and functions belong to the request's owner (for a schedule fire or public web chat, the agent's owner);
  // work no request started (recovery, timers, listeners) uses the Host owner.
  const currentOwner = () => requestOwnerOr(options.hostOwner);
  const consumerAuthorizationFor = (owner: OwnerScope) =>
    options.consumerAuthorizationSource
      ? options.consumerAuthorizationSource(owner)
      : sameOwner(owner, options.hostOwner)
        ? options.consumerAuthorization
        : undefined;
  // Each owner's agents use that owner's consumer identity: the request's (for a channel message or a visitor, the
  // agent's owner).
  const consumerAuthorization = () => consumerAuthorizationFor(currentOwner());
  const functions = options.functions.forOwner(currentOwner);
  const connection = options.connection;
  const required = <T>(given: T | undefined, sqlite: (db: NonNullable<typeof connection>) => T, name: string): T => {
    if (given !== undefined) return given;
    if (connection === undefined) throw new Error(`agent host needs ${name}: there is no SQLite connection to default to`);
    return sqlite(connection);
  };
  const agentStore = required(options.agentStore, (db) => new SqliteAgentStore(db), "an agent store");
  const artifactStore = required(options.artifacts?.store, sqliteArtifactStore, "an artifact store");
  const service = new AgentService({
    owner: options.hostOwner,
    ...(options.generatedSlugsOnly ? { generatedSlugsOnly: true } : {}),
    ...(options.agentDefinitions ? { definitionSource: options.agentDefinitions } : {}),
    ...(options.ownerRoots ? { ownsRoot: (owner: OwnerScope, root: string) => options.ownerRoots!.owns(owner, root) } : {}),
    store: agentStore,
    ...(options.memoryStore ? { memories: options.memoryStore } : {}),
    inboundEvents: required(options.inboundEvents, (db) => new SqliteInboundEventStore(db), "an inbound event store"),
    channels: required(options.revisions, (db) => new SqliteRevisionStore(db), "a revision store"),
    functions: {
      pinSession: (projectRoot, sessionId, functionIds) =>
        functions.service.pinSession(projectRoot, sessionId, functionIds),
    },
    purgeSessionArtifacts: (ids) => purgeSessionArtifacts(artifactStore, currentOwner(), ids),
    environment:
      options.environment ??
      createAgentEnvironment({
        owner: options.hostOwner,
        agentDir: options.agentDir,
        cwd: options.cwd,
        ...(options.channels ? { channels: options.channels, channelHost: () => options.channels?.lazyHost() } : {}),
        ...(options.modelCatalog ? { modelCatalog: options.modelCatalog } : {}),
      }),
    getConsumerPublication: () => {
      const auth = consumerAuthorization();
      return auth ? { identityEnabled: true, hasChannelConnection: (agentId, connectionId) => auth.hasChannelConnection(agentId, connectionId) } : undefined;
    },
  });
  await service.recoverInterruptedTurns();
  const artifacts = options.artifacts ?? createArtifactHostServices({ functions, store: artifactStore });
  // With the store as the truth, an agent's artifact bindings are checked against its stored definition, not a file.
  if (service.definitionSource === "store") {
    artifacts.catalog.useAgentDefinitions?.(async (projectRoot, agentId) => (await service.get(projectRoot, agentId)).definition ?? undefined);
    // A function an agent's stored definition attaches is in use, though no agent file names it.
    options.functions.service?.useAgentUsages(async (projectRoot, functionId) => {
      const owner = currentOwner();
      const projectKey = agentProjectKey(projectRoot);
      const usages: Array<{ kind: "agent"; path: string }> = [];
      for (const row of await agentStore.listDefinitions(owner, projectKey)) {
        if (row.archived || row.currentRevision === 0) continue;
        const revision = await agentStore.getRevision(owner, projectKey, row.agentId, row.currentRevision);
        if (revision?.definition.tools.functions?.some((attachment) => attachment.id === functionId)) {
          usages.push({ kind: "agent", path: `agents/${row.agentId}.agent.yaml` });
        }
      }
      return usages;
    });
  }
  const sessionArtifacts = options.sessionArtifacts ?? createSessionArtifactScope();
  let toolkit: ToolkitTool[] | undefined;
  let chatRef: AgentChatController | undefined;
  const backend =
    options.backend ??
    createPiAgentRuntime({
      owner: options.hostOwner,
      ...(options.memoryStore ? { memories: options.memoryStore } : {}),
      cwd: options.cwd,
      ...(options.piSessionFiles === false ? { sessionFiles: false } : {}),
      agentDir: options.agentDir,
      ...(options.modelCatalog ? { modelCatalog: options.modelCatalog } : {}),
      ...(options.modelAccess ? { modelAccess: options.modelAccess } : {}),
      ...(options.openRouterMaxTokens !== undefined ? { openRouterMaxTokens: options.openRouterMaxTokens } : {}),
      htmlCardsAvailable: () => options.sandboxAdvertised?.cardsReachable === true,
      sessionArtifacts,
      programs: artifacts.programs,
      catalog: artifacts.catalog,
      ...(options.cardRate ? { cardRate: options.cardRate } : {}),
      functionInvoker: functions,
      ...(options.toolkitDeps
        ? {
            toolkit: () =>
              (toolkit ??= buildToolkit({
                ...options.toolkitDeps!,
                cwd: options.cwd,
                agentService: service,
                ...(chatRef ? { agentChat: chatRef } : {}),
              })),
            publishAgentArtifact: async ({ agentId, sessionId, projectRoot, body }) => {
              const roots = await catalogRootsForArtifacts(options.toolkitDeps!.store);
              return publishSessionArtifact(
                { stores: artifactPublishStores(options.toolkitDeps!.store, artifactStore, { agents: agentStore }), roots, catalog: artifacts.catalog, programs: artifacts.programs },
                { ownerScope: currentOwner(), owner: { kind: "agent", agent: agentId }, projectRoot, source: { sessionId } },
                body,
              );
            },
            agentSessions: agentStore,
            sessionCards: ({ sessionId, projectRoot }) =>
              agentSessionCards(async () => (await service.getSession(projectRoot, sessionId)).messages),
            artifactStore: async () => {
              const roots = await catalogRootsForArtifacts(options.toolkitDeps!.store);
              return { stores: artifactPublishStores(options.toolkitDeps!.store, artifactStore, { agents: agentStore }), roots, consoleUrl: (hashPath: string) => consoleUrl({ ...options.toolkitDeps!, cwd: options.cwd }, hashPath) };
            },
          }
        : {}),
    });
  const evalGates = new EvalGateRegistry();
  const evalConsumers = new EvalConsumerRegistry();
  const chat = new AgentChatController({
    get consumerAuthorization() { return consumerAuthorization(); },
    service,
    backend,
    evalGates,
    evalConsumers,
    otlpSink: "otlpSink" in options ? options.otlpSink : otlpSinkFromEnv(),
    logError: (message) => console.error(message),
  });
  chatRef = chat;
  // Archived agents will not run again: let the runtime drop what it holds for their sessions.
  service.onArchived((_agentId, sessionIds) => {
    for (const sessionId of sessionIds) void chat.release(sessionId);
  });
  // Each owner's agents answer on that owner's connections, over the roots it owns, with that owner's consumer identity.
  const communications = new OwnerCommunications({
    roots: options.agentRoots,
    hostOwner: options.hostOwner,
    service,
    chat,
    store: agentStore,
    // With `channel_connections` off no agent listens on, receives from or replies over a connection.
    channels: (owner) =>
      isCapabilityDisabledByHost("channel_connections")
        ? undefined
        : options.channelHostFor ? options.channelHostFor(owner) : sameOwner(owner, options.hostOwner) ? options.channels?.lazyHost() : undefined,
    consumerAuthorization: consumerAuthorizationFor,
    listen: options.listenOnChannels === true,
    logError: (message) => console.error(message),
  });
  const publicChat = new PublicWebChat({
    get consumerAuthorization() { return consumerAuthorization(); },
    service,
    chat,
    roots: options.agentRoots,
    sandboxOrigins: () => options.sandboxAdvertised?.origins ?? [],
    // A getter: each visitor request runs in the owning agent's owner scope and reads that owner's artifacts.
    artifacts: { store: artifactStore, get owner() { return currentOwner(); } },
    allowedOrigins: (process.env.STAGEFLOW_PUBLIC_CHAT_ORIGINS ?? "")
      .split(",")
      .map((origin) => origin.trim())
      .filter((origin) => origin.length > 0),
    logError: (message) => console.error(message),
  });
  const contactCache = new Map<string, { at: number; value: { provider: string; contact: ContactInfo } | undefined }>();
  const channelContact = async (connectionId: string) => {
    const owner = currentOwner();
    const key = `${owner.id}\0${connectionId}`;
    const cached = contactCache.get(key);
    if (cached && Date.now() - cached.at < 60_000) return cached.value;
    const value = await communications.contact(owner, connectionId);
    // A failed lookup is retried on the next ask rather than remembered.
    if (value?.contact.ok !== false) contactCache.set(key, { at: Date.now(), value });
    return value;
  };
  const uiEvents = createUiEventHandler({
    service,
    chat,
    loadArtifact: async (projectRoot, key) => {
      const roots = options.toolkitDeps?.store ? await catalogRootsForArtifacts(options.toolkitDeps.store) : [];
      return loadChatArtifact(artifactStore, currentOwner(), roots, projectRoot, key);
    },
    query: (artifact, request) =>
      artifacts.queries.queryBinding(
        artifactStore,
        { owner: currentOwner(), projectRoot: artifact.projectRoot, projectId: artifact.projectId, functions },
        artifact.storageKey,
        request,
      ),
    validateArgs: (projectRoot, functionId, args) => validateChatBindingArgs(functions.service, projectRoot, functionId, args),
  });
  await communications.start();
  if (options.listenOnChannels) void communications.resumeInterrupted().catch((error) => console.error(`agent resume failed: ${String(error)}`));
  return { service, store: agentStore, chat, uiEvents, evalGates, evalConsumers, backend, communications, publicChat, channelContact, stop: async () => {
      await communications.stop();
      // The Host owns every runtime session's lifetime: nothing outlives it.
      await backend.dispose?.().catch((error: unknown) => console.error(`agent runtime dispose failed: ${String(error)}`));
    } };
}
