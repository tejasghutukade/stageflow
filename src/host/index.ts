/**
 * Public entry `stageflow/host`: start a Host on stores and model access the caller supplies.
 *
 * The Host serves what `sf ui` serves: the HTTP API, the operator console, `/mcp`, and the control-token and
 * Host-header checks. Every store not given falls back to today's local implementation (SQLite under
 * `$STAGEFLOW_HOME`, artifact content on disk), so a caller can swap one store at a time.
 * Option names here are semver-stable. See docs/embedding-a-host.md.
 */
import type { IdentityStorePort } from "../identity/storePort.js";
import type { IdentitySettingsStore } from "../identity/runtime.js";
import type { AuthorSessionStorePort } from "../agents/authorSessionStore.js";
import type { DraftStorePort } from "../drafts/draftStore.js";
import type { MemoryStorePort } from "../memory/store.js";
import { withStageBuiltinTools, type StagePort } from "../agent/port.js";
import { STAGE_BUILTIN_TOOL_NAMES, type StageBuiltinToolName } from "../tools/stageToolNames.js";
import type { AgentStorePort } from "../agents/storePort.js";
import { createPiStagePort } from "../agent/resolveStagePort.js";
import { readOpenRouterMaxTokens } from "../config/hostConfig.js";
import { ARTIFACT_BLOBS_CONFLICT, claimArtifactBlobStore } from "../artifacts/store.js";
import type { ArtifactStorePort } from "../artifacts/storePort.js";
import type { BlobStore } from "../blobs/blobStore.js";
import type { EmailTriggerStorePort } from "../email/triggerStorePort.js";
import type { RevisionStore } from "../catalog/revisionStore.js";
import { claimHostConfigStore, HOST_CONFIG_STORE_CONFLICT } from "../config/hostConfigSelection.js";
import type { McpGrantStore } from "../config/mcpGrantStore.js";
import { claimMcpGrantStore, MCP_GRANT_STORE_CONFLICT } from "../config/mcpGrantStoreSelection.js";
import type { HostConfigStore } from "../config/hostConfigStore.js";
import { claimMcpSignInSettings, readMcpSignInSettings, type McpSignInSettings } from "../config/mcpSignInSettings.js";
import type { CatalogDefinitionStore } from "../catalog/definitionStore.js";
import type { MailboxStore } from "../email/mailboxStore.js";
import type { SendLedgerStore } from "../sends/sendLedgerStore.js";
import { claimSendStores, SEND_STORES_CONFLICT } from "../sends/storeSelection.js";
import type { RunEventStore } from "../engine/eventStore.js";
import type { InboundEventStore } from "../inbound/inboundEventStore.js";
import type { ModelAccess } from "../models/modelAccess.js";
import type { OwnerScope } from "../owner/ownerScope.js";
import type { OwnerResolver } from "../owner/resolve.js";
import { runEventStoreFromStore } from "../runstore/createStore.js";
import type { RunStore } from "../runstore/port.js";
import { engineFromEnv } from "../runtime/engineChoice.js";
import { STAGE_EXECUTION_ENV } from "../runtime/stageConcurrency.js";
import type { RunManager } from "../runtime/runManager.js";
import type { AllowedHosts } from "../server/allowedHosts.js";
import type { ControlTokens } from "../server/controlToken.js";
import type { HostProfileResolver } from "../server/hostProfile.js";
import { DEFAULT_PORT } from "../server/createHttpHost.js";
import { claimStageWorkerUnavailable } from "../server/hostCapabilities.js";
import { startUiServer, type UiServerHandle } from "../server/http.js";
import { claimSecretSource, SECRET_SOURCE_CONFLICT } from "../secrets/hostSecretSource.js";
import type { SecretSource } from "../secrets/secretSource.js";
import type { TimerStore } from "../timers/timerStore.js";

export type { OwnerAnswer, OwnerResolveInput, OwnerResolver } from "../owner/resolve.js";
export type { Actor, ControlScope } from "../owner/access.js";
export type { HostProfile, HostProfileResolver } from "../server/hostProfile.js";
export type { McpSignInSettings } from "../config/mcpSignInSettings.js";
export { createPiStagePort, type PiStagePortOptions } from "../agent/resolveStagePort.js";
export type { StageBuiltinToolName } from "../tools/stageToolNames.js";

/** The kernel stores a Host runs on. Each one left out is the local implementation. */
export type HostStores = {
  /** Runs, stages and attempts. Default: SQLite under `$STAGEFLOW_HOME`. */
  run?: RunStore;
  /** The next engine's event log (`SF_ENGINE=next`). Default: the run store's own, which only the SQLite store keeps. */
  runEvents?: RunEventStore;
  /** Pipeline and agent revisions runs pin, and channels. Default: the run store's `revisions`. */
  revisions?: RevisionStore;
  /** Durable timers: schedule triggers, GitHub polls, agent schedules. Default: SQLite, or memory with an injected run store. */
  timers?: TimerStore;
  /** Webhook and agent delivery dedupe. Default: SQLite, or memory with an injected run store. */
  inboundEvents?: InboundEventStore;
  /**
   * Email trigger rules, evaluation receipts and dispatches of the Host's project. Default: SQLite under
   * `$STAGEFLOW_HOME/email-triggers`, or memory with an injected run store.
   */
  emailTriggers?: EmailTriggerStorePort;
  /**
   * Artifact rows: every publish, list, read, refresh and delete, and the index stages write. Content goes to `blobs`.
   * Default: SQLite, or memory with an injected run store that has none (logged once at start; artifacts do not
   * survive a restart).
   */
  artifacts?: ArtifactStorePort;
  /**
   * Agent definitions, revisions, sessions, messages, turns, approvals, deliveries, spans and eval scores: every
   * `/api/agents` route, agent chat, public web chat, agent schedules and inbound agent messages. Default: SQLite;
   * with an injected run store and none given the Host has no agents (`503 agent.store_unavailable`).
   */
  agents?: AgentStorePort;
  /**
   * Agent Author sessions and their unsaved drafts, per owner. Default: files under `$STAGEFLOW_HOME` (another
   * owner's under `owners/<digest>/`). `MemoryAuthorSessionStore` keeps them in memory; any implementation must pass
   * `defineAuthorSessionStoreConformance`.
   */
  authorSessions?: AuthorSessionStorePort;
  /**
   * Workshop chat sessions, builds and autosaves, Guide threads, and the Workshop model of owners other than the Host
   * owner. Also keeps Agent Author sessions when `authorSessions` is left out. Default: files under `$STAGEFLOW_HOME`
   * (another owner's under `owners/<digest>/`). `MemoryDraftStore` keeps them in memory; any implementation must pass
   * `defineDraftStoreConformance`.
   */
  drafts?: DraftStorePort;
  /**
   * Memories (their covers and cards), per owner. Default: folders under `$STAGEFLOW_HOME/memories` (another
   * owner's under `memories/.owners/<owner id>/`). `InMemoryMemoryStore` keeps them in memory; any implementation
   * must pass `defineMemoryStoreConformance`.
   */
  memories?: MemoryStorePort;
  /**
   * Managed consumer identity, for every owner: its database (`IdentityStorePort`, checked by
   * `defineIdentityStoreConformance`) and its settings (`IdentitySettingsStore`, checked by
   * `defineIdentitySettingsStoreConformance`). Default: per owner, a SQLite database and `settings.json` under
   * `$STAGEFLOW_HOME`. Its order API credential and signing key go to `secrets`.
   */
  identity?: { store: IdentityStorePort; settings: IdentitySettingsStore };
  /**
   * Live pipeline, task, trigger, eval and dataset files, per owner. Used when `pipelineDefinitions`,
   * `taskDefinitions`, `triggerDefinitions` or `evalDefinitions` is `"store"`. Default: SQLite on the run store, or memory with an
   * injected run store that has none. Must pass `defineCatalogDefinitionStoreConformance`.
   */
  catalog?: CatalogDefinitionStore;
  /**
   * Channel connections, A2A configuration, the console's MCP servers and email accounts, per owner. Default: today's
   * files (`connections.yaml`, `a2a.yaml`, `mcp/.mcp.json`, `.stageflow/email-accounts.json`). With one given, none
   * of those files is read or written, project-root `connections.yaml` and `a2a.yaml` included. Secrets they name go
   * to `secrets`. Must pass `defineHostConfigStoreConformance`. Hosts running in one process must agree on it.
   */
  config?: HostConfigStore;
  /**
   * MCP sign-ins (OAuth grants and pending sign-ins), per owner and server name. With it every owner signs in to its own
   * URL servers; without it only the local owner does, and the sign-ins are files under `$STAGEFLOW_HOME/agent`. With
   * one given, those files are neither read nor written. The Host encrypts each text with a key it keeps in `secrets`,
   * which must be given too. Must pass `defineMcpGrantStoreConformance`. Hosts running in one process must agree on it.
   */
  mcpGrants?: McpGrantStore;
  /**
   * What the Host has sent over channels and email, per owner, so a resumed stage or a retried tool call never sends
   * twice. Default: each project's `.stageflow/channel-sends.json` and `email-submissions.json`. With one given,
   * neither file is read or written. Must pass `defineSendLedgerStoreConformance`. Hosts running in one process must
   * agree on it.
   */
  sends?: SendLedgerStore;
  /**
   * How far each mailbox was read and the received events that go with it, per owner. Default: the project's
   * `.stageflow/email-events.json`. Must pass `defineMailboxStoreConformance`. Hosts running in one process must agree
   * on it.
   */
  mailboxes?: MailboxStore;
};

export type CreateHostOptions = {
  stores?: HostStores;
  /**
   * Artifact and A2A artifact content. Default: files under `$STAGEFLOW_HOME/artifacts` and `$STAGEFLOW_HOME/a2a-artifacts`.
   * Hosts running in one process must agree on it.
   */
  blobs?: BlobStore;
  /**
   * Every secret the Host is given, for every owner: channel connections, triggers, A2A caller tokens, consumer
   * identity's order API credential and signing key, console MCP secrets and the Cursor key. Read on each use, never
   * cached. Default: files under `$STAGEFLOW_CREDENTIAL_HOME` and `$STAGEFLOW_HOME/secrets`. With one given the Host
   * reads and writes none of those files. Must pass `defineSecretSourceConformance`. Hosts running in one process
   * must agree on it.
   */
  secrets?: SecretSource;
  /**
   * How the Host and its Pi stages open model runtimes. Default: the local implementation and the credentials
   * under `$STAGEFLOW_CREDENTIAL_HOME`. With `agent` given, build it with `createPiStagePort({ modelAccess })`.
   */
  modelAccess?: ModelAccess;
  /**
   * The built-in file and shell tools this Host's stages get, out of `read`, `bash`, `write`, `edit`, `grep`, `find`
   * and `ls`. One left out is not registered or named in the stage prompt, on either backend and in the stage worker.
   * Stage tools such as `write_stage_artifact` are unaffected. A browser stage needs `bash`, and a `cursor/...` stage fails
   * when any tool is left out. Default: all of them.
   */
  builtinTools?: readonly StageBuiltinToolName[];
  /**
   * Runs the stage attempts whose loop runs in the Host. Default: the Pi stage port on `modelAccess`. Claude stages
   * and `cursor/...` models never use it: they run in the stage worker.
   */
  agent?: StagePort;
  /** Address to listen on. Default `127.0.0.1` and port 3847; port 0 picks a free port. */
  listen?: { host?: string; port?: number };
  /** Project root runs default to. Default: the project that contains `cwd`. */
  rootDir?: string;
  /** Where the Host resolves its Stageflow context from. Default: `process.cwd()`. */
  cwd?: string;
  /** Host header allow list. Default: read from the environment, as `sf ui` does. */
  allowedHosts?: AllowedHosts;
  /** Bearer tokens the API and `/mcp` accept. Default: read from the environment and `$STAGEFLOW_HOME`. */
  controlTokens?: ControlTokens;
  /** Built console assets. Default: the package's `dist/ui`. */
  uiDistDir?: string;
  /**
   * Who owns each request: called for every API and `/mcp` request except public web chat (`/api/public/chat/`,
   * which runs as the owner of the agent its slug names), every trigger fire, and once at start for Host-level work
   * (`surface: "system"`). Return undefined to refuse a request (`401 owner_required`).
   * Default: every request belongs to the local owner.
   */
  resolveOwner?: OwnerResolver;
  /**
   * What the console shows about the request owner's workspace: its name, the address of its MCP client, and the help,
   * sign-in, sign-out and account pages. Called with the owner on each `GET /api/host-info`. Addresses must be absolute
   * `https` URLs; any other is left out with a warning. Given, the console also hides Guide and the MCP connect details
   * below `drive` and leaves Notifications to every scope. Default: none, and the console is unchanged.
   */
  hostProfile?: HostProfileResolver;
  /**
   * The project roots whose agents run on schedules and answer public web chat, with the owner each belongs to.
   * Called at start, on agent schedule reconcile ticks and when the public chat slug index is rebuilt (at most once a
   * second while visitors arrive). Default: the Host owner's default agent root, then every owner's registered
   * projects (`POST /api/projects`). Given, it replaces the default list.
   */
  agentRoots?: () => Promise<Array<{ owner: OwnerScope; projectRoot: string }>>;
  /**
   * The project root an owner other than the Host owner gets for agents, functions and channels when a request names
   * no `project_root`. Return undefined for an owner with no default: its requests must name a root, or are refused
   * with `400 project_root_required`. The root is created if missing and registered for that owner on first use; a
   * root another owner registered is refused (`project_root_not_owned`). Default: no owner but the Host owner has a default.
   * The Host owner's default is always its own project (`cwd`, or `$STAGEFLOW_HOME/workspace` when that is not writable).
   */
  defaultProjectRoot?: (owner: OwnerScope) => string | undefined | Promise<string | undefined>;
  /**
   * Public web chat. `generatedSlugsOnly`: the Host mints every link itself; a `web_chat.slug` an author or an agent
   * file supplies that is not the agent's current link is refused (`web_chat.slug_not_generated`), so links can be
   * rotated (`slug: ""`) but never chosen. Also set by `STAGEFLOW_WEB_CHAT_GENERATED_SLUGS=1`. Default: off.
   */
  webChat?: { generatedSlugsOnly?: boolean };
  /**
   * Where agent definitions live. `files` (default): each agent is `agents/<id>.agent.yaml` in its project root, as on
   * a local Host. `store`: the current revision in `stores.agents` is each agent's definition, and no file is written
   * or needed, so a Host whose disk is replaced keeps every agent. A file for an agent the store has never had is
   * imported once; after that the file is ignored.
   */
  agentDefinitions?: "files" | "store";
  /**
   * Where function definitions live. `files` (default): `functions/<id>.function.*` in its project root is the truth.
   * `store`: the current revision in `stores.run.functions` is, and the Host writes each project's `functions/` files
   * from it on every sync (replacing hand edits, restoring files a fresh disk lost, removing deleted functions), so
   * every reader of `functions/` sees the store. The project root must be writable; it need not survive restarts.
   */
  functionDefinitions?: "files" | "store";
  /**
   * Where pipeline definitions live. `files` (default): `*.pipeline.yaml` and the files they
   * read in the project root. `store`: those files live in `stores.catalog`, and the Host
   * writes the project's files from it on every sync, so a Host that starts on a fresh disk
   * keeps every pipeline. The same files give the same revision hash either way.
   */
  pipelineDefinitions?: "files" | "store";
  /**
   * Where task definitions live. `files` (default): `*.task.yaml` in the project root.
   * `store`: those files live in `stores.catalog`, with the same sync as pipelines.
   */
  taskDefinitions?: "files" | "store";
  /**
   * Where trigger definitions live. `files` (default): `*.trigger.yaml` in the project root.
   * `store`: those files live in `stores.catalog`, with the same sync as pipelines, so a schedule
   * still fires from a fresh disk.
   */
  triggerDefinitions?: "files" | "store";
  /**
   * Where evals and their datasets live. `files` (default): `*.eval.yaml` and
   * `*.dataset.jsonl|json|csv` in the project root. `store`: those files live in
   * `stores.catalog`, with the same sync as pipelines.
   */
  evalDefinitions?: "files" | "store";
  /**
   * Whether users choose where what they create is saved: the folder and the file names. Default `true`, as on a local
   * Host, where people edit the files. `false`: the console asks for no folder or file name and shows none, and the Host
   * picks them from the item's id without writing over anything. Reported as the `file_choice` capability.
   */
  fileChoice?: boolean;
  /**
   * What the Host tells the providers of MCP sign-ins: `returnAddress`, the public address sign-ins return to, and
   * `clientMetadataUrl`, a client id metadata document to present as its client id. An entry's own `oauth.redirectUri`
   * and `oauth.clientMetadataUrl` win. Each left out is `STAGEFLOW_MCP_RETURN_ADDRESS` or
   * `STAGEFLOW_MCP_CLIENT_METADATA_URL`. With neither, sign-ins return to this computer's loopback address.
   */
  mcpSignIn?: McpSignInSettings;
  /** Environment the Host reads its configuration from. Default: `process.env`. `SF_ENGINE` is always read from `process.env`. */
  env?: NodeJS.ProcessEnv;
};

export type StageflowHost = {
  /** Base URL of the operator console and HTTP API. */
  url: string;
  /** URL of the MCP endpoint. */
  mcpUrl: string;
  port: number;
  /** The run store the Host serves, wrapped with its change notifications. */
  store: RunStore;
  manager: RunManager;
  /**
   * Stop serving. Runs in flight are not failed or cancelled: a Host started later on the same stores resumes
   * them. Injected stores are left open; they belong to the caller. A run store the Host opened itself is closed.
   */
  close(): Promise<void>;
};

export class CreateHostError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CreateHostError";
  }
}

export async function createHost(options: CreateHostOptions = {}): Promise<StageflowHost> {
  const stores = options.stores ?? {};
  const env = options.env ?? process.env;
  if (
    stores.run !== undefined &&
    stores.runEvents === undefined &&
    runEventStoreFromStore(stores.run) === undefined &&
    engineFromEnv(process.env) === "next"
  ) {
    throw new CreateHostError(
      "SF_ENGINE=next needs stores.runEvents: the injected run store keeps no run event log",
    );
  }
  // The stage worker opens SQLite under the global home and local credentials, whatever the Host was given.
  const workerBlocked =
    options.modelAccess !== undefined ||
    options.blobs !== undefined ||
    options.secrets !== undefined ||
    Object.values(stores).some((store) => store !== undefined);
  if (workerBlocked && (process.env[STAGE_EXECUTION_ENV] === "process" || env[STAGE_EXECUTION_ENV] === "process")) {
    throw new CreateHostError(
      `${STAGE_EXECUTION_ENV}=process runs every stage in the stage worker, which opens local stores and credentials; it cannot be used with injected stores, blobs, secrets or modelAccess`,
    );
  }
  // A key file on disk would leave the sign-ins unreadable on a replaced disk, and readable to whoever has it.
  if (stores.mcpGrants !== undefined && options.secrets === undefined) {
    throw new CreateHostError("stores.mcpGrants needs secrets: the key that encrypts the sign-ins is kept there");
  }
  const unknownTool = options.builtinTools?.find((name) => !STAGE_BUILTIN_TOOL_NAMES.includes(name));
  if (unknownTool !== undefined) {
    throw new CreateHostError(
      `builtinTools: unknown tool "${unknownTool}"; the built-in tools are ${STAGE_BUILTIN_TOOL_NAMES.join(", ")}`,
    );
  }
  const cwd = options.cwd ?? process.cwd();
  // Only Pi stages run their loop in the Host: a Claude or Cursor stage goes to the stage worker whatever the manifest
  // selects, so the Host's own port is always Pi, even under a global `agent: claude` that a pipeline overrides.
  const openRouterMaxTokens = readOpenRouterMaxTokens(env);
  const agent = withStageBuiltinTools(
    options.agent ??
      createPiStagePort({
        ...(options.modelAccess !== undefined ? { modelAccess: options.modelAccess } : {}),
        openRouterMaxTokens,
      }),
    options.builtinTools,
  );
  let uninstallBlobs: () => void;
  try {
    uninstallBlobs = claimArtifactBlobStore(options.blobs);
  } catch (error) {
    if (error instanceof Error && error.message === ARTIFACT_BLOBS_CONFLICT) throw new CreateHostError(error.message);
    throw error;
  }
  let uninstallSecrets: () => void;
  try {
    uninstallSecrets = claimSecretSource(options.secrets);
  } catch (error) {
    uninstallBlobs();
    if (error instanceof Error && error.message === SECRET_SOURCE_CONFLICT) throw new CreateHostError(error.message);
    throw error;
  }
  let uninstallConfig: () => void;
  try {
    uninstallConfig = claimHostConfigStore(stores.config);
  } catch (error) {
    uninstallSecrets();
    uninstallBlobs();
    if (error instanceof Error && error.message === HOST_CONFIG_STORE_CONFLICT) throw new CreateHostError(error.message);
    throw error;
  }
  let uninstallSends: () => void;
  try {
    uninstallSends = claimSendStores({ sends: stores.sends, mailboxes: stores.mailboxes });
  } catch (error) {
    uninstallConfig();
    uninstallSecrets();
    uninstallBlobs();
    if (error instanceof Error && error.message === SEND_STORES_CONFLICT) throw new CreateHostError(error.message);
    throw error;
  }
  let uninstallGrants: () => void;
  try {
    uninstallGrants = claimMcpGrantStore(stores.mcpGrants);
  } catch (error) {
    uninstallSends();
    uninstallConfig();
    uninstallSecrets();
    uninstallBlobs();
    if (error instanceof Error && error.message === MCP_GRANT_STORE_CONFLICT) throw new CreateHostError(error.message);
    throw error;
  }
  let uninstallSignIn: () => void;
  let mcpSignIn: McpSignInSettings;
  try {
    mcpSignIn = readMcpSignInSettings(env, options.mcpSignIn);
    uninstallSignIn = claimMcpSignInSettings(mcpSignIn);
  } catch (error) {
    uninstallGrants();
    uninstallSends();
    uninstallConfig();
    uninstallSecrets();
    uninstallBlobs();
    throw new CreateHostError(error instanceof Error ? error.message : String(error));
  }
  const releaseWorker = workerBlocked ? claimStageWorkerUnavailable() : () => {};
  const uninstall = () => {
    releaseWorker();
    uninstallSignIn();
    uninstallGrants();
    uninstallSends();
    uninstallConfig();
    uninstallSecrets();
    uninstallBlobs();
  };
  let started: UiServerHandle;
  try {
    started = await startUiServer({
      agent,
      ...(options.builtinTools !== undefined ? { builtinTools: options.builtinTools } : {}),
      cwd,
      env,
      mcpSignIn,
      host: options.listen?.host ?? "127.0.0.1",
      port: options.listen?.port ?? DEFAULT_PORT,
      ...(options.rootDir !== undefined ? { rootDir: options.rootDir } : {}),
      ...(stores.run !== undefined ? { store: stores.run } : {}),
      ...(stores.runEvents !== undefined ? { runEvents: stores.runEvents } : {}),
      ...(stores.revisions !== undefined ? { revisions: stores.revisions } : {}),
      ...(stores.timers !== undefined ? { timerStore: stores.timers } : {}),
      ...(stores.inboundEvents !== undefined ? { inboundEvents: stores.inboundEvents } : {}),
      ...(stores.emailTriggers !== undefined ? { emailTriggerStore: stores.emailTriggers } : {}),
      ...(stores.artifacts !== undefined ? { artifactStore: stores.artifacts } : {}),
      ...(stores.agents !== undefined ? { agentStore: stores.agents } : {}),
      ...(stores.authorSessions !== undefined ? { authorSessions: stores.authorSessions } : {}),
      ...(stores.drafts !== undefined ? { drafts: stores.drafts } : {}),
      ...(stores.memories !== undefined ? { memoryStore: stores.memories } : {}),
      ...(stores.identity !== undefined ? { identityStores: stores.identity } : {}),
      ...(stores.catalog !== undefined ? { catalogStore: stores.catalog } : {}),
      ...(options.blobs !== undefined ? { blobs: options.blobs } : {}),
      ...(options.modelAccess !== undefined ? { modelAccess: options.modelAccess } : {}),
      ...(options.resolveOwner !== undefined ? { ownerResolver: options.resolveOwner } : {}),
      ...(options.hostProfile !== undefined ? { hostProfile: options.hostProfile } : {}),
      ...(options.agentRoots !== undefined ? { agentRoots: options.agentRoots } : {}),
      ...(options.defaultProjectRoot !== undefined ? { defaultProjectRoot: options.defaultProjectRoot } : {}),
      ...(options.fileChoice !== undefined ? { fileChoice: options.fileChoice } : {}),
      ...(options.webChat !== undefined ? { webChat: options.webChat } : {}),
      ...(options.agentDefinitions !== undefined ? { agentDefinitions: options.agentDefinitions } : {}),
      ...(options.functionDefinitions !== undefined ? { functionDefinitions: options.functionDefinitions } : {}),
      ...(options.pipelineDefinitions !== undefined ? { pipelineDefinitions: options.pipelineDefinitions } : {}),
      ...(options.taskDefinitions !== undefined ? { taskDefinitions: options.taskDefinitions } : {}),
      ...(options.triggerDefinitions !== undefined ? { triggerDefinitions: options.triggerDefinitions } : {}),
      ...(options.evalDefinitions !== undefined ? { evalDefinitions: options.evalDefinitions } : {}),
      ...(options.allowedHosts !== undefined ? { allowedHosts: options.allowedHosts } : {}),
      ...(options.controlTokens !== undefined ? { controlTokens: options.controlTokens, controlTokensInjected: true } : {}),
      ...(options.uiDistDir !== undefined ? { uiDistDir: options.uiDistDir } : {}),
    });
  } catch (error) {
    uninstall();
    throw error;
  }
  const { boot, manager, store } = started;
  if (manager === undefined || store === undefined) {
    const reason = boot.serveBlocked?.reason ?? "the Host started without a run store";
    await closeHandle(started);
    uninstall();
    throw new CreateHostError(`Host cannot serve: ${reason}`);
  }
  let closing: Promise<void> | undefined;
  return {
    url: started.url,
    mcpUrl: started.mcpUrl,
    port: started.port,
    store,
    manager,
    close: () =>
      (closing ??= (async () => {
        manager.stopAcceptingWork();
        manager.dropNextEngineLoops();
        try {
          await closeHandle(started);
          // A store the Host opened itself is the Host's to close; injected stores belong to the caller.
          if (stores.run === undefined) await store.close();
        } finally {
          uninstall();
        }
      })()),
  };
}

async function closeHandle(started: UiServerHandle): Promise<void> {
  const { boot } = started;
  boot.stopGcInterval();
  boot.stopStageHeartbeat();
  boot.stopScheduleSource();
  boot.stopGithubPollSource();
  boot.stopEmailSource();
  await boot.stopTimerDriver();
  await new Promise<void>((resolve, reject) => {
    started.server.close((error) => (error ? reject(error) : resolve()));
    started.server.closeAllConnections?.();
  });
}
