import { randomUUID } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import {
  type AgentSession,
  defineTool,
  type ExtensionFactory,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { createHostModelAccess } from "../../models/localModelAccess.js";
import type { ModelAccess } from "../../models/modelAccess.js";
import { requestOwnerOr, runWithOwner } from "../../owner/context.js";
import type { OwnerScope } from "../../owner/ownerScope.js";
import { collectMcpExtensionToolNames } from "../../agent/piAdapter.js";
import { prepareProviderForSession } from "../../agent/piSessionAssembly.js";
import { openSessionStep } from "../../agent/sessionStep.js";
import { PROJECT_WORKING_TREE_LABEL } from "../../agent/sandboxPiTools.js";
import { createAgentToolExecutor, type AgentToolExecutor } from "./agentExecutor.js";
import {
  cursorCredentialMissingReason,
  isCursorModelRef,
  cursorKeyEnv,
  readCursorApiKey,
} from "../../agent/cursorProvider.js";
import { findProviderSupport } from "../../agent/providerSupport.js";
import { agentHoldsSaveCard, grantedBuiltinTools, type AgentDefinition } from "../../config/loadAgent.js";
import { stripIdentityToolsFromDefinition } from "../consumerSafety.js";
import { bindStageMemory, type StageMemory } from "../../memory/access.js";
import { MemoryError, memoryHostFor } from "../../memory/host.js";
import type { MemoryStorePort } from "../../memory/store.js";
import { memorySession } from "../../tools/memoryTools.js";
import { resolveSkillByName } from "../../config/listSkills.js";
import { resolveStageMcpServers } from "../../config/resolveStageMcpServers.js";
import { globalStageflowHome } from "../../project/globalHome.js";
import { isUsableAuthFile, resolveCredentialBinding } from "../../runtime/credentialBinding.js";
import { ModelCatalog } from "../../models/catalog.js";
import { AgentError } from "../errors.js";
import { MEMORY_STORE_BASH_DENIED, memoryStorePathInCommand } from "../../memory/bashDeny.js";
import { compactionUsageCost, type CompactionEndSessionEvent } from "../../agent/compactionEvents.js";
import { createStallWatchdog, resolveAgentStallTimeoutMs } from "../../agent/stallWatchdog.js";
import { memoryHome } from "../../memory/host.js";
import { appendAgentArtifactPrompt, bindAgentArtifactDelete, bindAgentArtifactRead, bindAgentArtifactRefresh, readAgentPublishPath, type AgentPublishTool } from "../artifactTools.js";
import { previewPresentArgs } from "../../artifacts/inlinePreview.js";
import { toPiTool, type GenUiPiTool } from "../../genui/adapters/pi.js";
import { TurnBudget } from "../../genui/budget.js";
import { PUBLISH_KINDS } from "../../genui/kindsList.js";
import { genUiPresentPrompt } from "../../genui/prompt.js";
import { messageReplayText } from "../../genui/replay.js";
import { htmlSignal, surfaceKey, uiPolicy, type ArtifactStoreAccess, type Surface } from "../../genui/surface.js";
import type { CardSource } from "../../genui/cards.js";
import { PRESENT_UI_TOOL_NAME, presentUiSpec, publishArtifactSpec, saveCardSpec } from "../../genui/tools.js";
import type { BindingCatalog } from "../../artifacts/bindings.js";
import { createBindingCatalog } from "../../artifacts/bindings.js";
import { createProgramValidation, type ProgramValidationGate } from "../../artifacts/program.js";
import type { AgentStorePort } from "../storePort.js";
import { agentSessionIsEval, SessionPublishError, type SessionPublishBody, type SessionPublishSuccess } from "../../artifacts/sessionPublish.js";
import { createSessionArtifactScope, type SessionArtifactScope } from "../../artifacts/sessionScope.js";
import { createCardRateLimiter, type CardRateLimiter } from "../../genui/budget.js";
import { forbiddenWriteTarget } from "../policy.js";
import { prepareExecutionLaunch, type SandboxRunner } from "../sandbox.js";
import { grantedStageflowTools, isOperatorOnlyTool, type ToolkitTool } from "../../toolkit/index.js";
import { grantIdForPiTool, STAGEFLOW_PI_PREFIX, type CompleteInput, type CompleteResult, type ConversationBackend, type TurnHooks } from "./types.js";
import { resolveFunctionTools, type FunctionToolInvoker, type ResolvedFunctionTool } from "../../functions/toolCall.js";

export type PiRuntimeOptions = {
  cwd: string;
  /**
   * Keep a Pi session file per session under `$STAGEFLOW_HOME/agents/pi-sessions` (default true). The files are a
   * transcript only: a session is rebuilt from the agent store's messages, never from them. A Host whose agent store
   * is injected keeps none, so nothing of a conversation lives on its local disk.
   */
  sessionFiles?: boolean;
  agentDir: string;
  /** Owner of sessions opened outside a request. Inside a request, that request's owner is used. */
  owner: OwnerScope;
  /** The Host's memories, for agents that attach them. Default: the folders under `$STAGEFLOW_HOME`. */
  memories?: MemoryStorePort;
  /** Host-owned catalog; when absent, a fresh catalog is created for this runtime. */
  modelCatalog?: ModelCatalog;
  /**
   * Model access a Host injected; it owns credentials, so no auth.json is needed. When absent, the local
   * implementation is created for this runtime and a session needs a usable auth.json (or a provider extension).
   */
  modelAccess?: ModelAccess;
  sandbox?: SandboxRunner;
  /** Whether chat readers can reach the HTML card sandbox: live.html cards are taught and accepted only while true. */
  htmlCardsAvailable?: boolean | (() => boolean);
  /** Stageflow's own tools, built lazily because they need Host services that start after the runtime. */
  toolkit?: () => ToolkitTool[];
  /** Publishes as this agent. The owner and session source are applied here, not from the model. */
  publishAgentArtifact?: (input: {
    agentId: string;
    sessionId: string;
    projectRoot: string;
    body: SessionPublishBody;
  }) => Promise<SessionPublishSuccess>;
  /** The artifact store present_ui uses to show saved artifacts and save one-off programs. Absent when the Host has none. */
  artifactStore?: () => Promise<ArtifactStoreAccess | undefined>;
  /** Agent sessions, read once per session to keep an eval session's artifacts hidden. Absent: artifacts are visible. */
  agentSessions?: Pick<AgentStorePort, "getSession">;
  /** The cards a session has shown, read from its stored messages, for save_card. Absent: save_card is not offered. */
  sessionCards?: (input: { sessionId: string; projectRoot: string }) => CardSource;
  /** Host-owned session artifact rate limit. Created for this runtime when omitted. */
  sessionArtifacts?: SessionArtifactScope;
  /** Host-owned program validation gate. Created for this runtime when omitted. */
  programs?: ProgramValidationGate;
  /** Host-owned binding catalog. Created for this runtime when omitted. */
  catalog?: BindingCatalog;
  /** Host-owned card rate limit. Created for this runtime when omitted. */
  cardRate?: CardRateLimiter;
  /** Host function invoker. A stage worker calls the parent instead. */
  functionInvoker?: FunctionToolInvoker;
  /**
   * How long a session may sit unused before its Pi session and isolated MCP processes are released. A later message
   * reopens it from the stored transcript. Default 30 minutes; 0 keeps sessions until released or disposed.
   */
  idleReleaseMs?: number;
  /** Test seam: replaces session construction. */
  openSession?: (input: OpenSessionInput) => Promise<OpenedSession>;
  /** OpenRouter session output cap. Default: Host env, else 32768. `0` leaves Pi's catalog limit. */
  openRouterMaxTokens?: number;
};

export type OpenSessionInput = {
  /** Why the model is opened: an agent turn, or a one-shot judge call. */
  purpose: "agent" | "agent-judge";
  /** The agent session this Pi session serves; names its tool workspace. */
  sessionId?: string;
  consumerTools?: import("../../identity/types.js").ConsumerRuntimeTool[];
  projectRoot: string;
  definition: AgentDefinition;
  systemPrompt: string;
  /** Pi tool names the session may expose. */
  toolNames: string[];
  /** Runs before each tool call; the session wires it to `pi.on("tool_call")`. */
  gate: (call: { toolCallId: string; toolName: string; input: Record<string, unknown>; askFirst?: boolean }) => Promise<{ block: true; reason: string; terminate?: boolean } | undefined>;
  delegateTool?: (agentId: string, message: string, callId: string) => Promise<string>;
  /** Stageflow tools this agent is granted. save_artifact is never included. */
  stageflowTools?: ToolkitTool[];
  /** In-session publish tool, present only when the agent holds artifacts.write. */
  agentPublishTool?: AgentPublishTool;
  /** In-session present_ui tool, present only when the agent holds ui.present. */
  presentUiTool?: GenUiPiTool;
  /** In-session save_card tool: ui.present with cards kept in the conversation, plus artifacts.write. */
  saveCardTool?: GenUiPiTool;
  memory?: StageMemory;
  /** Defaults to true; one-shot judge sessions have no use for it. */
  workingState?: boolean;
  hooks: () => TurnHooks | undefined;
  functionTools?: ResolvedFunctionTool[];
};

export type OpenedSession = {
  session: Pick<AgentSession, "prompt" | "subscribe" | "dispose"> & { abort?: AgentSession["abort"]; getSessionStats?: AgentSession["getSessionStats"] };
  /** Tool names that exist on the session (builtins + MCP + delegation) for grant mapping. */
  toolNames: string[];
  /** Starts the session's MCP call limit over. */
  resetMcpCalls?: () => void;
  shutdown(): Promise<void>;
};

/** Runs the agent tool gate before every call, except for tools the session wiring marks as internal. */
export function createAgentGateExtension(gate: OpenSessionInput["gate"], isInternalTool: (toolName: string) => boolean): ExtensionFactory {
  return (pi) => {
    pi.on("tool_call", async (event) => {
      if (isInternalTool(event.toolName)) return undefined;
      return gate({ toolCallId: event.toolCallId, toolName: event.toolName, input: event.input as Record<string, unknown> });
    });
  };
}

function piToolNames(definition: AgentDefinition): string[] {
  return grantedBuiltinTools(definition);
}

async function projectContext(projectRoot: string): Promise<string> {
  for (const name of ["AGENTS.md", "CLAUDE.md"]) {
    try {
      const text = await readFile(path.join(projectRoot, name), "utf8");
      return `\n\n# Project context (${name})\n${text.slice(0, 20_000)}`;
    } catch {
      continue;
    }
  }
  return "";
}

function textOf(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => (block && typeof block === "object" && (block as { type?: string }).type === "text" ? String((block as { text?: string }).text ?? "") : ""))
    .join("");
}

function replayPrompt(prior: Array<{ role: string; text: string; parts?: Parameters<typeof messageReplayText>[0]["parts"] }>): string {
  return [
    "Earlier conversation in this session (restored after a restart). Continue from it; do not re-ask answered questions.",
    "",
    ...prior.map((m) => `${m.role}: ${messageReplayText(m)}`),
  ].join("\n");
}


async function openPiSession(options: PiRuntimeOptions, input: OpenSessionInput): Promise<OpenedSession> {
  const owner = requestOwnerOr(options.owner);
  const { definition, projectRoot } = input;
  const modelId =
    definition.model.id ??
    (await (options.modelCatalog ?? new ModelCatalog({ cwd: options.cwd, owner })).defaultModel());
  // Cursor's SDK agent runs its own file and shell tools beside Pi's, so grants and ask-first cannot hold.
  if (
    isCursorModelRef(modelId) &&
    ((input.functionTools?.length ?? 0) > 0 ||
      input.consumerTools !== undefined ||
      process.env.STAGEFLOW_AGENTS_ALLOW_CURSOR_NATIVE_TOOLS !== "1")
  ) {
    throw new AgentError(
      "agent.backend_unavailable",
      "Cursor models run their own file and shell tools outside this agent's grants and approvals. Choose another provider's model, or set STAGEFLOW_AGENTS_ALLOW_CURSOR_NATIVE_TOOLS=1 on the Host to accept that.",
    );
  }
  const provider = findProviderSupport(modelId);
  // Injected model access owns its credentials; only the local default reads auth.json.
  if (!provider && options.modelAccess === undefined && !isUsableAuthFile(resolveCredentialBinding(options.cwd).authPath)) {
    throw new AgentError("agent.backend_unavailable", "Provider auth is not configured. Add credentials in Providers, then retry.");
  }
  const preparedProvider = prepareProviderForSession(provider, modelId);
  if (!preparedProvider.ok) throw new AgentError("agent.backend_unavailable", preparedProvider.error);
  const extensionPaths = preparedProvider.extensionPaths;
  const restoreProvider = preparedProvider.restore;
  let agentTools: AgentToolExecutor | undefined;
  const cleanup = () => {
    agentTools?.kill();
    restoreProvider?.();
  };

  try {
    await mkdir(options.agentDir, { recursive: true });
    const mcpServers = Object.keys(definition.tools.mcp);
    const resolvedMcp =
      mcpServers.length > 0
        ? await runWithOwner(owner, () => resolveStageMcpServers({ projectRoot, allowlist: mcpServers, env: {}, scope: { kind: "agent" } }))
        : undefined;

    const skillPaths: string[] = [];
    for (const name of definition.tools.skills) {
      const skill = await resolveSkillByName(name, { cwd: projectRoot, agentDir: options.agentDir });
      if (!skill) throw new AgentError("agent.backend_unavailable", `Skill "${name}" is not installed`);
      skillPaths.push(skill.filePath);
    }

    const sessionDir = options.sessionFiles === false ? undefined : path.join(globalStageflowHome(), "agents", "pi-sessions");
    if (sessionDir !== undefined) await mkdir(sessionDir, { recursive: true });
    const tools = createAgentToolExecutor({
      owner,
      sessionId: input.sessionId ?? `${input.purpose}:${randomUUID()}`,
      projectRoot,
      stageflowHome: globalStageflowHome(),
      ...(input.memory ? { memoryHome: memoryHome() } : {}),
    });
    agentTools = tools;
    let mcpAsks: (toolName: string) => Promise<boolean> = async () => false;
    const opened = await openSessionStep({
      owner,
      purpose: input.purpose,
      modelAccess: options.modelAccess ?? createHostModelAccess(),
      ...(options.openRouterMaxTokens !== undefined ? { openRouterMaxTokens: options.openRouterMaxTokens } : {}),
      // The agent session this model runtime serves, for model access that records usage.
      ...(input.sessionId !== undefined ? { attribution: { sessionId: input.sessionId } } : {}),
      modelRef: modelId,
      cwd: projectRoot,
      agentDir: options.agentDir,
      sessionManager: sessionDir === undefined ? SessionManager.inMemory(projectRoot) : SessionManager.create(projectRoot, sessionDir),
      systemPrompt: input.systemPrompt,
      context: { workingState: input.workingState !== false },
      leadingExtensions: (wiring) => [
        {
          name: "stageflow-agent-gate",
          factory: createAgentGateExtension(
            async (call) => input.gate((await mcpAsks(call.toolName)) ? { ...call, askFirst: true } : call),
            wiring.isInternalTool,
          ),
        },
      ],
      extensionPaths,
      skillPaths,
      mcp: { servers: resolvedMcp, canAsk: true, onAttached: (asks) => { mcpAsks = asks; } },
      onModelRuntime: async (modelRuntime) => {
        if (!isCursorModelRef(modelId)) return;
        const key = await readCursorApiKey(cursorKeyEnv(owner), undefined, owner);
        if (!key) throw new AgentError("agent.backend_unavailable", cursorCredentialMissingReason());
        await modelRuntime.setRuntimeApiKey("cursor", key);
      },
      ...(definition.model.thinking !== undefined
        ? { defaultThinkingLevel: definition.model.thinking as Parameters<AgentSession["setThinkingLevel"]>[0] }
        : {}),
      tools: ({ loader, wiring, mcpAttached }) => {
        const toolNames = [...input.toolNames];
        toolNames.push(...wiring.toolNames);
        if (mcpAttached) {
          const mcp = collectMcpExtensionToolNames(loader);
          if (!mcp.ok) throw new AgentError("agent.backend_unavailable", `MCP adapter registered unrequested tool(s): ${mcp.unrequested.join(", ")}`);
          // Only tools the definition grants are exposed; the gate repeats this check on every call.
          toolNames.push(
            ...mcp.names.filter((name) => {
              const id = grantIdForPiTool(name, mcpServers, []);
              const dot = id.indexOf(".");
              if (dot < 0) return false;
              const allowed = definition.tools.mcp[id.slice(0, dot)];
              return allowed?.includes("*") || allowed?.includes(id.slice(dot + 1));
            }),
          );
        }
        const customTools = [];
        for (const tool of input.consumerTools ?? []) {
          customTools.push(defineTool({
            name: tool.name,
            label: tool.name,
            description: tool.description,
            parameters: Type.Unsafe(tool.parameters),
            constrainedSampling: { type: "json_schema", strict: "prefer" },
            execute: async (_id: string, args: Record<string, unknown>, signal?: AbortSignal) => ({
              content: [{ type: "text" as const, text: await tool.execute(args, signal ?? new AbortController().signal) }], details: {},
            }),
          }));
          toolNames.push(tool.name);
        }
        if (input.delegateTool) {
          for (const agentId of definition.sub_agents) {
            customTools.push(
              defineTool({
                name: `agent_${agentId}`,
                label: `Ask ${agentId}`,
                description: `Hand a task to the "${agentId}" agent and get its reply.`,
                parameters: Type.Object({ message: Type.String({ description: "The task or question for the agent." }) }),
                constrainedSampling: { type: "json_schema", strict: "prefer" },
                execute: async (callId: string, args: { message: string }) => {
                  const reply = await input.delegateTool!(agentId, args.message, callId);
                  return { content: [{ type: "text" as const, text: reply }], details: {} };
                },
              }),
            );
            toolNames.push(`agent_${agentId}`);
          }
        }

        if (input.memory) {
          for (const definition of memorySession(input.memory).tools) {
            customTools.push(defineTool({
              ...definition,
              constrainedSampling: { type: "json_schema", strict: "prefer" },
            }));
            toolNames.push(definition.name);
          }
        }

        for (const tool of input.functionTools ?? []) {
          customTools.push(
            defineTool({
              name: tool.name,
              label: tool.name,
              description: tool.description,
              parameters: Type.Unsafe(tool.parameters),
              constrainedSampling: { type: "json_schema", strict: "prefer" },
              execute: async (callId: string, args: unknown) => {
                const result = await tool.run(args, callId);
                if (!result.ok) throw new Error(result.text);
                return { content: [{ type: "text" as const, text: result.text }], details: {} };
              },
            }),
          );
          if (!toolNames.includes(tool.name)) toolNames.push(tool.name);
        }

        if (input.agentPublishTool) {
          const tool = input.agentPublishTool;
          customTools.push(
            defineTool({
              name: tool.name,
              label: tool.label,
              description: tool.description,
              parameters: tool.parameters,
              constrainedSampling: { type: "json_schema", strict: "prefer" },
              execute: async (callId: string, args: unknown) => tool.execute(callId, args),
            }),
          );
          if (!toolNames.includes(tool.name)) toolNames.push(tool.name);
        }

        for (const tool of [input.presentUiTool, input.saveCardTool]) {
          if (!tool) continue;
          customTools.push(
            defineTool({
              name: tool.name,
              label: tool.label,
              description: tool.description,
              parameters: tool.parameters,
              constrainedSampling: { type: "json_schema", strict: "prefer" },
              execute: async (callId: string, args: unknown) => tool.execute(callId, args),
            }),
          );
          if (!toolNames.includes(tool.name)) toolNames.push(tool.name);
        }

        for (const tool of input.stageflowTools ?? []) {
          customTools.push(
            defineTool({
              name: `${STAGEFLOW_PI_PREFIX}${tool.name}`,
              label: tool.name,
              description: tool.description,
              parameters: Type.Unsafe(tool.parameters),
              constrainedSampling: { type: "json_schema", strict: "prefer" },
              execute: async (_id: string, args: Record<string, unknown>, signal?: AbortSignal) => {
                const result = await tool.run(args ?? {}, { signal: signal ?? new AbortController().signal, caller: { agentId: definition.id, definition } });
                if (!result.ok) throw new Error(result.text);
                return { content: [{ type: "text" as const, text: result.text }], details: {} };
              },
            }),
          );
          toolNames.push(`${STAGEFLOW_PI_PREFIX}${tool.name}`);
        }

        return {
          names: toolNames,
          custom: customTools,
          builtins: { executor: tools.executor, env: tools.env, workspaceLabel: PROJECT_WORKING_TREE_LABEL },
        };
      },
    });
    if (!opened.ok) {
      const failure = opened.failure;
      if (failure.kind === "mcp_failed") {
        if (failure.error !== undefined) throw failure.error;
        throw new AgentError("agent.backend_unavailable", `MCP tool metadata unavailable for: ${mcpServers.join(", ")}`);
      }
      if (failure.kind === "extension_load_failed") {
        throw new AgentError("agent.backend_unavailable", `Failed to load extension(s): ${failure.detail}`);
      }
      if (failure.kind === "model_not_found") {
        throw new AgentError("agent.model_not_found", failure.message, [
          { path: "model.id", code: "model_not_found", message: failure.message },
        ]);
      }
      throw new AgentError("agent.backend_unavailable", failure.message);
    }
    const { step } = opened;
    return {
      session: step.session,
      toolNames: step.toolNames,
      resetMcpCalls: () => step.resetMcpCalls(),
      shutdown: async () => {
        await step.shutdown();
        cleanup();
      },
    };
  } catch (error) {
    cleanup();
    throw error;
  }
}

type Bound = {
  opened: OpenedSession;
  definitionKey: string;
  hooks: TurnHooks | undefined;
  mcpServers: string[];
  subAgents: string[];
  functionTools: ResolvedFunctionTool[];
  /** Cards drawn in the current turn. Reset at the start of each turn. */
  budget: TurnBudget;
  /** Armed while no turn runs; releases the session when it fires. */
  idleTimer?: ReturnType<typeof setTimeout> | undefined;
  /** Set while a turn runs: the stall watchdog's pause handle. */
  stall?: { hold(): () => void } | undefined;
};

/** Seconds of silence from the model before a turn is failed. 0 turns the watchdog off. */
function stallTimeoutMs(): number {
  return resolveAgentStallTimeoutMs();
}

export const DEFAULT_IDLE_RELEASE_MS = 30 * 60_000;

/** Idle window from the option, else STAGEFLOW_AGENT_SESSION_IDLE_MINUTES, else 30 minutes. 0 disables. */
function idleReleaseMs(options: PiRuntimeOptions): number {
  if (options.idleReleaseMs !== undefined) return Math.max(0, options.idleReleaseMs);
  const minutes = Number(process.env.STAGEFLOW_AGENT_SESSION_IDLE_MINUTES);
  return process.env.STAGEFLOW_AGENT_SESSION_IDLE_MINUTES !== undefined && Number.isFinite(minutes) && minutes >= 0 ? minutes * 60_000 : DEFAULT_IDLE_RELEASE_MS;
}

export function createPiAgentRuntime(options: PiRuntimeOptions): ConversationBackend {
  const cardRate = options.cardRate ?? createCardRateLimiter();
  const bound = new Map<string, Bound>();
  const idleMs = idleReleaseMs(options);
  const sessionArtifacts = options.sessionArtifacts ?? createSessionArtifactScope();
  const programs = options.programs ?? createProgramValidation();
  const catalog = options.catalog ?? createBindingCatalog();

  const disarmIdle = (state: Bound) => {
    if (state.idleTimer) clearTimeout(state.idleTimer);
    state.idleTimer = undefined;
  };
  const armIdle = (sessionId: string, state: Bound) => {
    disarmIdle(state);
    if (idleMs <= 0) return;
    state.idleTimer = setTimeout(() => {
      state.idleTimer = undefined;
      // A turn that started since is not idle; its end re-arms the timer.
      if (state.hooks || bound.get(sessionId) !== state) return;
      bound.delete(sessionId);
      void state.opened.shutdown().catch(() => undefined);
    }, idleMs);
    state.idleTimer.unref?.();
  };
  const open = options.openSession ?? ((input: OpenSessionInput) => openPiSession(options, input));

  async function ensure(input: CompleteInput): Promise<{ state: Bound; fresh: boolean }> {
    const existing = bound.get(input.sessionId);
    if (existing) return { state: existing, fresh: false };
    const { projectRoot } = input;
    const allowedSubAgents = new Set(
      input.anonymousPublicTools ? (input.anonymousPublicSafeSubAgents ?? []) : (input.consumerSafeSubAgents ?? []),
    );
    const definition = input.anonymousPublicTools
      ? {
          ...stripIdentityToolsFromDefinition(input.definition),
          sub_agents: input.definition.sub_agents.filter((id) => allowedSubAgents.has(id)),
        }
      : input.consumerTools === undefined
        ? input.definition
        : {
            ...input.definition,
            project_context: false,
            memories: [],
            tools: { ...input.definition.tools, builtin: [], builtin_tools: [], mcp: {}, skills: [], browser: false,
              functions: [],
              stageflow: { groups: [], tools: [] } },
            sub_agents: input.definition.sub_agents.filter((id) => allowedSubAgents.has(id)),
          };
    if (definition.model.backend !== "pi") {
      throw new AgentError("agent.backend_unavailable", `The ${definition.model.backend} backend is not available for agents yet.`);
    }
    const attachedFunctions = definition.tools.functions ?? [];
    if (attachedFunctions.length > 0 && definition.model.id !== undefined && isCursorModelRef(definition.model.id)) {
      throw new AgentError(
        "agent.backend_unavailable",
        "Cursor models run their own file and shell tools outside this agent's grants and approvals. Choose another provider's model, or set STAGEFLOW_AGENTS_ALLOW_CURSOR_NATIVE_TOOLS=1 on the Host to accept that.",
      );
    }
    let functionTools: ResolvedFunctionTool[] = [];
    if (attachedFunctions.length > 0) {
      const resolved = await resolveFunctionTools({
        projectRoot,
        attachments: attachedFunctions,
        ...(options.functionInvoker ? { invoker: options.functionInvoker } : {}),
        execution: () => ({ agent: definition.id, session: input.sessionId }),
      });
      if (!resolved.ok) throw new AgentError("agent.invalid", resolved.reason);
      functionTools = resolved.tools;
    }
    await prepareExecutionLaunch(definition, projectRoot, options.sandbox);
    const mcpServers = Object.keys(definition.tools.mcp);
    const subAgents = [...definition.sub_agents];
    const grantedSf = new Set(grantedStageflowTools(definition.tools.stageflow));
    const stageflowTools = (options.toolkit?.() ?? [])
      .filter((tool) => grantedSf.has(tool.name) && tool.name !== "save_artifact" && !isOperatorOnlyTool(tool.name))
      .map((tool) => {
        if (tool.name === "delete_artifact") return bindAgentArtifactDelete(tool, definition.id, projectRoot);
        if (tool.name === "refresh_artifact") return bindAgentArtifactRefresh(tool, definition.id, projectRoot);
        if (tool.name === "get_artifact") return bindAgentArtifactRead(tool, projectRoot, input.anonymousPublicTools ? input.sessionId : undefined);
        return tool;
      });
    const budget = new TurnBudget();
    const surfaceOwner = requestOwnerOr(options.owner);
    const surface: Surface = {
      key: surfaceKey("agent", input.sessionId),
      id: input.sessionId,
      owner: { kind: "agent", agent: definition.id },
      ownerScope: surfaceOwner,
      hidden: options.agentSessions ? await agentSessionIsEval(options.agentSessions, surfaceOwner, input.sessionId) : false,
      projectRoot,
      policy: {
        ...uiPolicy(definition.ui, htmlSignal(options.htmlCardsAvailable)),
        canSave: agentHoldsSaveCard(definition) && options.sessionCards !== undefined && options.artifactStore !== undefined,
        canPublish: grantedSf.has("save_artifact") ? { kinds: PUBLISH_KINDS } : false,
        ...(input.anonymousPublicTools ? { visitorSession: true } : {}),
      },
      budget,
      ...(options.artifactStore ? { artifacts: options.artifactStore } : {}),
      ...(options.sessionCards ? { cards: options.sessionCards({ sessionId: input.sessionId, projectRoot }) } : {}),
      sessionArtifacts,
      programs,
      catalog,
      cardRate,
      publish: {
        readPath: (rawPath) => readAgentPublishPath(projectRoot, globalStageflowHome(), rawPath),
        publish: (body) => {
          if (!options.publishAgentArtifact) {
            return Promise.reject(new SessionPublishError("artifact.invalid_shape", "artifact publish is not available"));
          }
          return options.publishAgentArtifact({ agentId: definition.id, sessionId: input.sessionId, projectRoot, body });
        },
      },
    };
    const agentPublishTool: AgentPublishTool | undefined = surface.policy.canPublish ? toPiTool(publishArtifactSpec("agent"), surface) : undefined;
    const presentUiTool = surface.policy.canPresent ? toPiTool(presentUiSpec(surface.policy), surface) : undefined;
    const saveCardTool = surface.policy.canSave ? toPiTool(saveCardSpec("agent"), surface) : undefined;
    const state: Bound = { opened: undefined as never, definitionKey: definition.id, hooks: undefined, mcpServers, subAgents, functionTools, budget };
    const context = definition.project_context ? await projectContext(projectRoot) : "";
    let memory: StageMemory | undefined;
    if (definition.memories?.length) {
      try {
        memory = await bindStageMemory(memoryHostFor(process.env, () => requestOwnerOr(options.owner), options.memories), definition.memories);
      } catch (error) {
        const code = error instanceof MemoryError ? error.code : "MEMORY_UNREADABLE";
        throw new AgentError("agent.invalid", `Memory could not be opened (${code})`);
      }
    }
    const withArtifacts = appendAgentArtifactPrompt(
      `${definition.instructions}${context}${memory ? `\n\n${memorySession(memory).prompt}` : ""}${input.senderFact ? `\n\n${input.senderFact}` : ""}`,
      definition,
      projectRoot,
    );
    const presentSection = genUiPresentPrompt(surface.policy);
    const systemPrompt = presentSection === undefined ? withArtifacts : `${withArtifacts}\n\n${presentSection}`;
    state.opened = await open({
      purpose: "agent",
      sessionId: input.sessionId,
      projectRoot,
      definition,
      systemPrompt,
      toolNames: [
        ...piToolNames(definition),
        ...functionTools.map((tool) => tool.name),
        ...(agentPublishTool ? [agentPublishTool.name] : []),
        ...(presentUiTool ? [presentUiTool.name] : []),
        ...(saveCardTool ? [saveCardTool.name] : []),
      ],
      ...(functionTools.length > 0 ? { functionTools } : {}),
      hooks: () => state.hooks,
      ...(input.consumerTools !== undefined ? { consumerTools: input.consumerTools } : {}),
      ...(memory ? { memory } : {}),
      ...(stageflowTools.length > 0 ? { stageflowTools } : {}),
      ...(agentPublishTool ? { agentPublishTool } : {}),
      ...(presentUiTool ? { presentUiTool } : {}),
      ...(saveCardTool ? { saveCardTool } : {}),
      ...(subAgents.length > 0 ? { delegateTool: (agentId, message, callId) => state.hooks!.delegate(agentId, message, callId) } : {}),
      gate: async (call) => {
        const hooks = state.hooks;
        if (!hooks) return { block: true, reason: "No turn is active" };
        const functionTool = functionTools.find((tool) => tool.name === call.toolName);
        const tool = functionTool
          ? `function.${functionTool.functionId}`
          : input.consumerTools?.find((tool) => tool.name === call.toolName)?.grantId
            ?? grantIdForPiTool(call.toolName, mcpServers, subAgents);
        // Every tool whose arguments name a path is checked, not only write/edit. `bash` cannot be: see forbiddenWriteTarget.
        if (forbiddenWriteTarget(projectRoot, globalStageflowHome(), call.toolName, call.input) !== undefined) {
          return { block: true, reason: "Agent definitions and Stageflow state cannot be written by an agent." };
        }
        if (memory && call.toolName === "bash") {
          const command = call.input.command;
          if (typeof command === "string" && memoryStorePathInCommand(command, memoryHome())) {
            return { block: true, reason: MEMORY_STORE_BASH_DENIED };
          }
        }
        const release = state.stall?.hold();
        const decision = await hooks.gate({ id: call.toolCallId, tool, input: call.input, ...(call.askFirst ? { askFirst: true } : {}) }).finally(() => release?.());
        return decision.allow ? undefined : { block: true, reason: decision.reason, ...(decision.stopTurn ? { terminate: true } : {}) };
      },
    });
    bound.set(input.sessionId, state);
    return { state, fresh: true };
  }

  return {
    id: "pi",
    async complete(input) {
      const { state, fresh } = await ensure(input);
      disarmIdle(state);
      state.budget.reset();
      state.opened.resetMcpCalls?.();
      state.hooks = input.hooks;
      const user = input.messages.at(-1);
      if (!user || user.role !== "user") return { text: "", toolOutputs: [] };
      const { session } = state.opened;
      const toolOutputs: string[] = [];
      let text = "";
      let presentRaw = "";
      /** Set while the latest assistant message ended in a model error; a later reply (Pi's retry) clears it. */
      let modelError: string | undefined;
      const usage = { inputTokens: 0, outputTokens: 0, costUsd: 0 };
      let inflight: { inputTokens: number; outputTokens: number; costUsd: number } | undefined;
      const statsBefore = session.getSessionStats?.();
      let startedAt = new Date();
      let compactionStartedAt: Date | undefined;
      const calls = new Map<string, { id: string; tool: string; input: Record<string, unknown> }>();
      // A model call that goes quiet (provider queue, dropped connection) must not hold the session forever.
      // Waiting on a person (approval), a running tool or a sub-agent is not a stall.
      const stallMs = stallTimeoutMs();
      const watchdog = createStallWatchdog({
        ms: stallMs,
        onStall: () => {
          void session.abort?.();
        },
      });
      state.stall = {
        hold() {
          return watchdog.hold();
        },
      };
      const toolHolds = new Map<string, () => void>();
      const hookTail: Promise<unknown>[] = [];
      const trackHook = (result: void | Promise<void>) => {
        if (result !== undefined) hookTail.push(Promise.resolve(result));
      };
      const unsubscribe = session.subscribe((event) => {
        watchdog.touch();
        const e = event as Record<string, unknown> & {
          type?: string;
          assistantMessageEvent?: { type?: string; delta?: string; partial?: { usage?: { input?: number; output?: number; cost?: { total?: number } } } };
          message?: {
            role?: string;
            model?: string;
            content?: unknown;
            usage?: { input: number; output: number; cost?: { total?: number } };
            stopReason?: string;
            errorMessage?: string;
          };
          toolCallId?: string;
          toolName?: string;
          args?: Record<string, unknown>;
          result?: { content?: unknown; isError?: boolean };
          isError?: boolean;
        };
        if (e.type === "message_update") {
          const partial = e.assistantMessageEvent?.partial?.usage;
          if (partial) inflight = { inputTokens: partial.input ?? 0, outputTokens: partial.output ?? 0, costUsd: partial.cost?.total ?? 0 };
        }
        if (e.type === "compaction_start") compactionStartedAt = new Date();
        else if (e.type === "compaction_end") {
          const end = event as unknown as CompactionEndSessionEvent;
          const info = compactionUsageCost(end);
          usage.inputTokens += info.inputTokens;
          usage.outputTokens += info.outputTokens;
          usage.costUsd += info.costUsd;
          const model = (session as { model?: { id?: string } }).model?.id;
          if (end.result?.usage) {
            trackHook(input.hooks.modelFinished({ startedAt: compactionStartedAt ?? new Date(), endedAt: new Date(), ...info, ...(model ? { model } : {}) }));
          }
        } else if (e.type === "message_start" && e.message?.role === "assistant") startedAt = new Date();
        else if (e.type === "message_update" && e.assistantMessageEvent?.type === "text_delta" && typeof e.assistantMessageEvent.delta === "string") {
          text += e.assistantMessageEvent.delta;
          input.onDelta(e.assistantMessageEvent.delta);
        } else if (e.type === "message_update" && e.assistantMessageEvent?.type === "toolcall_delta") {
          const update = e.assistantMessageEvent as { delta?: string; contentIndex?: number; partial?: { content?: Array<{ name?: string }> } };
          const index = update.contentIndex ?? 0;
          const name = update.partial?.content?.[index]?.name;
          if (name === PRESENT_UI_TOOL_NAME || (name === undefined && presentRaw.length > 0)) {
            if (typeof update.delta === "string") presentRaw += update.delta;
            input.onUiPreview?.(previewPresentArgs(presentRaw));
          } else if (name && name !== PRESENT_UI_TOOL_NAME) {
            presentRaw = "";
          }
        } else if (e.type === "message_end" && e.message?.role === "assistant") {
          const u = e.message.usage;
          let info = { inputTokens: u?.input ?? 0, outputTokens: u?.output ?? 0, costUsd: u?.cost?.total ?? 0 };
          if (inflight && info.inputTokens + info.outputTokens === 0 && info.costUsd === 0) info = inflight;
          inflight = undefined;
          usage.inputTokens += info.inputTokens;
          usage.outputTokens += info.outputTokens;
          usage.costUsd += info.costUsd;
          trackHook(input.hooks.modelFinished({ startedAt, endedAt: new Date(), ...info, ...(e.message.model ? { model: e.message.model } : {}) }));
          const final = textOf(e.message.content);
          if (final && !text) text = final;
          modelError = e.message.stopReason === "error" ? (e.message.errorMessage?.trim() || "The model call failed.") : undefined;
        } else if (e.type === "tool_execution_start" && e.toolCallId && e.toolName) {
          if (e.toolName === PRESENT_UI_TOOL_NAME) {
            presentRaw = JSON.stringify(e.args ?? {});
            input.onUiPreview?.(previewPresentArgs(presentRaw));
          }
          const functionTool = state.functionTools.find((tool) => tool.name === e.toolName);
          const call = {
            id: e.toolCallId,
            tool: functionTool ? `function.${functionTool.functionId}` : grantIdForPiTool(e.toolName, state.mcpServers, state.subAgents),
            input: e.args ?? {},
          };
          calls.set(e.toolCallId, call);
          toolHolds.set(e.toolCallId, state.stall!.hold());
          input.hooks.toolStarted(call);
        } else if (e.type === "tool_execution_end" && e.toolCallId) {
          presentRaw = "";
          toolHolds.get(e.toolCallId)?.();
          toolHolds.delete(e.toolCallId);
          const call = calls.get(e.toolCallId);
          if (call) {
            const output = textOf(e.result?.content);
            toolOutputs.push(output);
            trackHook(input.hooks.toolFinished(call, { ok: !(e.isError ?? e.result?.isError), output }));
          }
        }
      });
      const onAbort = () => void session.abort?.();
      input.signal.addEventListener("abort", onAbort, { once: true });
      try {
        const prior = input.messages.slice(0, -1).map((m) => ({
          role: m.role,
          text: m.text,
          ...(m.parts?.length ? { parts: m.parts } : {}),
        }));
        let toolInstruction = "";
        watchdog.touch();
        if (input.requestedTool) {
          const release = state.stall!.hold();
          try {
            const decision = await input.hooks.gate(input.requestedTool);
            if (!decision.allow) {
              text = decision.reason;
              input.onDelta(text);
              return { text, toolOutputs, usage };
            }
            toolInstruction = `\n\nCall the tool ${input.requestedTool.tool} with these arguments and no others: ${JSON.stringify(input.requestedTool.input)}`;
          } finally {
            release();
          }
        }
        const prompt = (fresh && prior.length > 0 ? `${replayPrompt(prior)}\n\nuser: ${user.text}` : user.text) + toolInstruction;
        await session.prompt(prompt);
      } finally {
        if (input.signal.aborted && usage.inputTokens + usage.outputTokens === 0 && usage.costUsd === 0) {
          if (inflight) {
            usage.inputTokens += inflight.inputTokens;
            usage.outputTokens += inflight.outputTokens;
            usage.costUsd += inflight.costUsd;
          } else {
            const after = session.getSessionStats?.();
            if (after && statsBefore) {
              usage.inputTokens += Math.max(0, after.tokens.input - statsBefore.tokens.input);
              usage.outputTokens += Math.max(0, after.tokens.output - statsBefore.tokens.output);
              usage.costUsd += Math.max(0, after.cost - statsBefore.cost);
            }
          }
        }
        watchdog.dispose();
        for (const release of toolHolds.values()) release();
        input.signal.removeEventListener("abort", onAbort);
        unsubscribe();
        await Promise.all(hookTail);
        state.hooks = undefined;
        state.stall = undefined;
        if (bound.get(input.sessionId) === state) armIdle(input.sessionId, state);
      }
      if (watchdog.stalled) {
        throw new AgentError(
          "agent.model_timeout",
          `The model stopped responding for ${Math.round(stallMs / 1000)} seconds. Try again, or pick a faster model or a lower thinking level.`,
        );
      }
      // A refused or failed model call ends Pi's prompt normally; the turn must fail with the reason, as a stage does.
      if (modelError !== undefined && !input.signal.aborted) {
        throw new AgentError("agent.backend_unavailable", `The model call failed: ${modelError}`);
      }
      return { text, toolOutputs, usage };
    },
    async judge(input) {
      const opened = await open({
        purpose: "agent-judge",
        projectRoot: input.projectRoot,
        definition: { ...input.definition, tools: { ...input.definition.tools, builtin: [], builtin_tools: [], mcp: {}, skills: [] }, sub_agents: [] },
        systemPrompt: input.systemPrompt ?? "You are a strict evaluator. Answer only with the requested number.",
        toolNames: [],
        workingState: false,
        gate: async () => ({ block: true, reason: "No tools" }),
        hooks: () => undefined,
      });
      let out = "";
      const unsubscribe = opened.session.subscribe((event) => {
        const e = event as { type?: string; assistantMessageEvent?: { type?: string; delta?: string } };
        if (e.type === "message_update" && e.assistantMessageEvent?.type === "text_delta") out += e.assistantMessageEvent.delta ?? "";
      });
      const onAbort = () => void opened.session.abort?.();
      input.signal.addEventListener("abort", onAbort, { once: true });
      try {
        await opened.session.prompt(input.prompt);
      } finally {
        input.signal.removeEventListener("abort", onAbort);
        unsubscribe();
        await opened.shutdown();
      }
      return out;
    },
    async release(sessionId) {
      const state = bound.get(sessionId);
      bound.delete(sessionId);
      if (state) disarmIdle(state);
      await state?.opened.shutdown();
    },
    async dispose() {
      const all = [...bound.values()];
      bound.clear();
      for (const state of all) disarmIdle(state);
      await Promise.all(all.map((state) => state.opened.shutdown()));
    },
  };
}
