import type { BootProviderResult } from "../agent/bootProviderConfig.js";
import type { MemoryStorePort } from "../memory/store.js";
import type { ProviderAuthContext } from "../agent/providerAuth.js";
import type { AgentChatController } from "../agents/chatTurn.js";
import type { ConversationBackend } from "../agents/sessions.js";
import type { AgentService } from "../agents/service.js";
import type { OwnerRoots } from "../agents/ownerRoots.js";
import type { FunctionInvoker } from "../functions/invoke.js";
import type { FunctionService } from "../functions/service.js";
import type { RunStore } from "../runstore/port.js";
import type { RunChangeBus } from "../runtime/runChangeBus.js";
import type { EngineStatus } from "../evals/engine/promptfoo/status.js";
import type { EvalRunManager } from "../evals/manager.js";
import type { TriageDeps } from "../evals/triage/service.js";
import type { ChannelService } from "../channels/service.js";
import type { IssueFetch } from "../config/importTask.js";
import type { MemoryHost } from "../memory/host.js";
import type { RunManager } from "../runtime/runManager.js";
import type { ToolsetId } from "../toolkit/meta.js";
import type { ModelCatalog } from "../models/catalog.js";
import type { ArtifactHostServices } from "../artifacts/bindingQuery.js";
import type { CardRateLimiter } from "../genui/budget.js";

export type McpToolsetSession = {
  loadedToolsetIds: readonly ToolsetId[];
  baseUrl: string;
};

export type McpToolDeps = {
  manager: RunManager;
  store: RunStore;
  cwd: string;
  agentDir?: string;
  providerAuthContext?: ProviderAuthContext;
  projectRoot?: string;
  providerBoot?: BootProviderResult;
  agentService?: AgentService;
  /** Which owner each project root belongs to. Absent: every call acts on the Host's default agent root, as on a one-owner Host. */
  ownerRoots?: OwnerRoots;
  /** Where Guide threads are kept, for tools that read the calling thread. */
  drafts?: import("../drafts/drafts.js").DraftsHost;
  functionService?: FunctionService;
  catalogDefinitions?: import("../catalog/definitionService.js").CatalogDefinitionService;
  functionInvoker?: FunctionInvoker;
  agentChat?: AgentChatController;
  agentConversationBackend?: ConversationBackend;
  evalRunManager?: EvalRunManager;
  evalEngineStatus?: () => EngineStatus;
  /** Failure sorting seams: key lookup, fetch and base URL for the Jev classifier, or a judge model (tests). */
  triage?: Omit<TriageDeps, "store">;
  /** Host connections. Absent when the process has no channel service. */
  channels?: ChannelService;
  /** Host memories under $STAGEFLOW_HOME. Absent when memory is not configured. */
  memories?: MemoryHost;
  /** Host-owned model catalog. */
  modelCatalog?: ModelCatalog;
  /** Host-owned artifact refresh, query budgets, catalog, and program validation. */
  artifacts?: ArtifactHostServices;
  /** Host-owned card rate limit. */
  cardRate?: CardRateLimiter;
  /** GitHub issue fetch for `import_task`. Tests inject this. Production uses the default client. */
  issueFetch?: IssueFetch;
  /** Connect-time toolset selection and reconnect base URL for `get_started`. */
  mcpToolsetSession?: McpToolsetSession;
  /** Aborts when the Host is shutting down; long waits end with `host_shutting_down`. */
  waitSignal?: AbortSignal;
};

/** Validation options that check a pipeline's memories against the Host's memory store. */
export function memoryStoreOption(deps: Pick<McpToolDeps, "memories">): { memories?: MemoryStorePort } {
  return deps.memories ? { memories: deps.memories.store } : {};
}

export type McpHttpDeps = McpToolDeps & {
  runChangeBus: RunChangeBus;
};
