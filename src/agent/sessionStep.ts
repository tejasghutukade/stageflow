import {
  type AgentSession,
  type AgentSessionEvent,
  type DefaultResourceLoader,
  type InlineExtension,
  type ModelRuntime,
  resolveCliModel,
  type SessionManager,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Effect } from "effect";
import type { SessionContextWiring } from "../compaction/sessionWiring.js";
import { readOpenRouterMaxTokens } from "../config/hostConfig.js";
import type { ResolvedMcpServers } from "../config/resolveStageMcpServers.js";
import { runEffect } from "../effect/runEffect.js";
import { withDeadline } from "../effect/time.js";
import type { ModelAccess, ModelAttribution, ModelPurpose } from "../models/modelAccess.js";
import type { OwnerScope } from "../owner/ownerScope.js";
import { withExecEnv } from "../toolExecutor/execEnv.js";
import { STAGE_BUILTIN_TOOL_NAMES } from "../tools/stageToolNames.js";
import type { ToolExecutor } from "../toolExecutor/types.js";
import type { IndependenceLevel } from "../types/stage.js";
import { addModelUsage, emptyStageUsage, type StageUsage } from "../types/usage.js";
import { addCompactionUsage, type CompactionEndSessionEvent } from "./compactionEvents.js";
import {
  capOpenRouterOutput,
  openRouterOverrideMaxTokens,
} from "./openRouterOutputCap.js";
import { createMcpCallBudget, type McpCallBudget } from "./mcpCallBudget.js";
import { attachIsolatedMcp, type IsolatedMcpAttach } from "./piIsolatedMcp.js";
import { createMcpResultStripExtension, mcpSessionSecrets } from "./mcpResultStripExtension.js";
import { assemblePiSessionLoader, createPiSessionContext, mcpExtensionTools } from "./piSessionAssembly.js";
import { attachProviderProbe, type ProviderProbe } from "./providerProbe.js";
import { createPiAgentSession } from "./piSessionFactory.js";
import { createStageFileTools, type MissingFileHint } from "./stageFileTools.js";
import type { WorkingTreeWorkspaceLabel } from "./sandboxPiTools.js";

/** The built-in file and shell tool names a session step binds to its executor. */
export const SESSION_BUILTIN_TOOL_NAMES = STAGE_BUILTIN_TOOL_NAMES;

/**
 * Built-in `read`, `write`, `edit`, `bash`, `grep`, `find` and `ls`, all bound to one executor. With `env`, every
 * command runs with exactly that environment (`withExecEnv`), never the Host's.
 */
export type SessionBuiltinTools = {
  executor: ToolExecutor;
  env?: Record<string, string>;
  readonlyDir?: string;
  missingFileGuidance?: string;
  workspaceLabel?: WorkingTreeWorkspaceLabel;
  /** Replaces a `read` or `edit` "file not found" error for a path the caller knows better. */
  missingFileHint?: MissingFileHint;
};

export type SessionToolSpec = {
  /**
   * The session's tool allowlist, built-in names included. Context tools (`working_state`) the list leaves out are
   * appended by the step; list `wiring.toolNames` to place them yourself.
   */
  names: string[];
  custom: ToolDefinition[];
  /** The `custom` tools that call an MCP server, so they count against the call limit. */
  mcpTools?: readonly string[];
  /**
   * Required: every built-in name is bound to this executor whether or not `names` lists it, so no session ever gets
   * Pi's own Host-side file and shell tools. A session with none passes a refusing executor.
   */
  builtins: SessionBuiltinTools;
};

export type SessionToolsContext = {
  loader: DefaultResourceLoader;
  wiring: SessionContextWiring;
  /** Whether MCP servers were attached to this session. */
  mcpAttached: boolean;
};

export type ResolvedSessionModel = {
  model: string;
  ref?: string;
  thinkingLevel?: string;
  /** Set when Pi matched the authored ref to a different model id. */
  remapped?: ModelRemap;
};

export type ModelRemap = { authored: string; resolved: string };

/** The remap, when `resolved` is another model than the ref names beyond its `provider/` prefix and level. */
export function modelRemap(
  authored: string,
  resolved: { provider: string; id: string },
  thinkingLevel?: string,
): ModelRemap | undefined {
  const suffix = thinkingLevel !== undefined ? `:${thinkingLevel}` : "";
  const ref = suffix && authored.endsWith(suffix) ? authored.slice(0, -suffix.length) : authored;
  const wanted = ref.toLowerCase();
  const id = resolved.id.toLowerCase();
  if (wanted === id || wanted === `${resolved.provider.toLowerCase()}/${id}`) return undefined;
  return { authored, resolved: resolved.id };
}

export type SessionStepInput = {
  owner: OwnerScope;
  purpose: ModelPurpose;
  modelAccess: ModelAccess;
  /** Only the stage worker passes one; see `OpenModelRuntimeInput.binding`. */
  binding?: { authPath: string };
  /** Which run, session or attempt the step serves; passed to `openModelRuntime` as is. */
  attribution?: ModelAttribution;
  modelRef: string;
  cwd: string;
  agentDir: string;
  sessionManager: SessionManager;
  systemPrompt: string;
  /** The caller already put the context guidance (`working_state`) in the system prompt. */
  systemPromptIncludesGuidance?: boolean;
  context: { workingState: boolean; independence?: IndependenceLevel };
  /** Extensions that run before the context wiring's, built from it (for budget exemptions). */
  leadingExtensions?: (wiring: SessionContextWiring) => InlineExtension[];
  /** Provider extension paths, from `prepareProviderForSession`. The caller owns their restore. */
  extensionPaths?: string[];
  skillPaths?: string[];
  mcp?: {
    servers: ResolvedMcpServers | undefined;
    /** Whether an Ask tool can be put to a person. `asks` then says which calls the caller's gate has to ask about. */
    canAsk?: boolean;
    onAttached?: (asks: (toolName: string) => Promise<boolean>) => void;
    /** The caller's own tools call MCP servers too (`mcpTools`), with or without servers here. */
    hostTools?: boolean;
  };
  /** The tools, built once the loader has loaded (MCP tool names are known only then). A string is a refusal. */
  tools: (context: SessionToolsContext) => Promise<SessionToolSpec | string> | SessionToolSpec | string;
  /** Called once the model runtime is open, before anything else (a runtime API key, for example). May throw. */
  onModelRuntime?: (runtime: ModelRuntime) => Promise<void> | void;
  /** Called after the session exists and before extensions bind. */
  onSessionCreated?: (session: AgentSession) => void;
  onResolvedModel?: (resolved: ResolvedSessionModel) => Promise<void> | void;
  /** Thinking level when the model ref names none. */
  defaultThinkingLevel?: Parameters<AgentSession["setThinkingLevel"]>[0];
  /**
   * OpenRouter output cap applied to the session model. Default: `STAGEFLOW_OPENROUTER_MAX_TOKENS`,
   * else 32768. `0` leaves Pi's catalog limit.
   */
  openRouterMaxTokens?: number;
  /** Every session event, after usage is counted. */
  onEvent?: (event: AgentSessionEvent, session: AgentSession) => void;
  /** A ledger the step adds usage to, in place. Defaults to a fresh one. */
  usage?: StageUsage;
};

export type SessionStepFailure =
  | { kind: "model_access_unavailable"; message: string }
  | { kind: "mcp_failed"; message: string; error?: unknown }
  | { kind: "extension_load_failed"; message: string; detail: string }
  | { kind: "tools_rejected"; message: string }
  | { kind: "model_not_found"; message: string }
  | { kind: "set_model_failed"; message: string }
  | { kind: "mcp_connect_failed"; message: string };

export type SessionStepRun = { prompt: string } | { continue: true };

export type SessionStepResult = {
  /** Usage of this run alone. The handle's `usage` holds the total. */
  usage: StageUsage;
  aborted: boolean;
};

export type SessionStep = {
  session: AgentSession;
  sessionManager: SessionManager;
  modelRuntime: ModelRuntime;
  toolNames: string[];
  /** Everything the session has used so far, compaction included. */
  usage: StageUsage;
  /** Why the last model turn failed; undefined when it did not end on a provider error. */
  providerFailure: ProviderProbe["lastFailure"];
  /**
   * Switch the session to another model ref of the same runtime before the next run. Uses the ref's thinking level,
   * or `defaultThinkingLevel`. Throws when the ref does not resolve.
   */
  selectModel(modelRef: string): Promise<{ model: string; thinkingLevel?: string }>;
  run(step: SessionStepRun, options?: { signal?: AbortSignal }): Promise<SessionStepResult>;
  /** Aborts the running turn. Tools see the abort through their signal. */
  abort(): Promise<void>;
  /** Starts the MCP call limit over, for a caller that limits each turn rather than the session. */
  resetMcpCalls(): void;
  /** Abort (bounded), dispose and stop MCP. Safe to call twice. */
  shutdown(): Promise<void>;
};

export type OpenSessionStepResult =
  | { ok: true; step: SessionStep }
  | { ok: false; failure: SessionStepFailure };

const SHUTDOWN_ABORT_MS = 3_000;

type PiAssistantUsage = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost?: { total?: number };
};

/** The MCP calls already answered in the transcript. */
function mcpCallsIn(sessionManager: SessionManager, isMcpTool: (name: string) => boolean): number {
  const entries = (sessionManager.getBranch?.() ?? []) as ReadonlyArray<{ type?: string; message?: { role?: string; toolName?: string } }>;
  return entries.filter((entry) =>
    entry.type === "message" && entry.message?.role === "toolResult" && isMcpTool(entry.message.toolName ?? "")).length;
}

/** Add one assistant message's usage and cost (as pi-ai reports it) to a ledger. Other messages are ignored. */
export function addAssistantMessageUsage(usage: StageUsage, message: unknown): void {
  if (!message || typeof message !== "object") return;
  const msg = message as { role?: unknown; model?: unknown; usage?: unknown };
  if (msg.role !== "assistant" || typeof msg.model !== "string" || !msg.usage) return;
  const u = msg.usage as PiAssistantUsage;
  addModelUsage(usage, msg.model, {
    inputTokens: u.input,
    outputTokens: u.output,
    cacheReadInputTokens: u.cacheRead,
    cacheCreationInputTokens: u.cacheWrite,
    costUsd: u.cost?.total ?? 0,
  });
}

/** Abort with a bound (a provider bridge mid-flight can hang `waitForIdle`), then dispose. Errors are ignored. */
export async function shutdownAgentSession(session: AgentSession | undefined): Promise<void> {
  if (!session) return;
  await runEffect(
    withDeadline(
      Effect.promise(() => session.abort().catch(() => undefined)),
      SHUTDOWN_ABORT_MS,
      () => undefined,
    ),
  ).catch(() => undefined);
  try {
    session.dispose();
  } catch {
    // ignore dispose errors during teardown
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Open one Pi session the way every Host caller must: the model only through `ModelAccess`, settings only through
 * `createPiSettingsManager()`, compaction and `working_state` only through `createSessionContextWiring`, the
 * built-in file and shell tools only through the given executor, and usage counted here, once.
 *
 * A refusal before the session exists is returned as a failure. An error binding extensions or waiting for MCP is
 * thrown after the step cleans up, so callers can map their own error types.
 */
export async function openSessionStep(input: SessionStepInput): Promise<OpenSessionStepResult> {
  const fail = (failure: SessionStepFailure): OpenSessionStepResult => ({ ok: false, failure });
  const modelRuntime = await input.modelAccess.openModelRuntime({
    owner: input.owner,
    purpose: input.purpose,
    ...(input.binding !== undefined ? { binding: input.binding } : {}),
    ...(input.attribution !== undefined ? { attribution: input.attribution } : {}),
  });
  if (modelRuntime === undefined) {
    return fail({ kind: "model_access_unavailable", message: "Model access is unavailable." });
  }

  let attached: IsolatedMcpAttach | undefined;
  let session: AgentSession | undefined;
  let unsubscribe: (() => void) | undefined;
  const cleanup = async () => {
    unsubscribe?.();
    attached?.cancel?.();
    await shutdownAgentSession(session);
  };
  try {
    await input.onModelRuntime?.(modelRuntime);
    const servers = input.mcp?.servers;
    attached = await attachIsolatedMcp(servers, { owner: input.owner, canAsk: input.mcp?.canAsk === true });
    const asks = attached.asks;
    if (asks) input.mcp?.onAttached?.(asks);
    const sessionContext = createPiSessionContext({
      workingState: input.context.workingState,
      ...(input.context.independence !== undefined ? { independence: input.context.independence } : {}),
    });
    const { contextWiring, settingsManager } = sessionContext;
    // First, so no later extension (the output budget writes to disk) sees a server's credential.
    let mcpLoader: DefaultResourceLoader | undefined;
    const stripping: InlineExtension[] = attached.extensionFactories !== undefined && servers !== undefined
      ? [{
          name: "stageflow-mcp-result-strip",
          factory: createMcpResultStripExtension({
            isMcpTool: (name) => mcpLoader !== undefined && mcpExtensionTools(mcpLoader).includes(name),
            secrets: mcpSessionSecrets(servers, input.owner, attached.sent),
          }),
        }]
      : [];
    const hostMcpTools = new Set<string>();
    const isMcpTool = (name: string) =>
      hostMcpTools.has(name) || (mcpLoader !== undefined && mcpExtensionTools(mcpLoader).includes(name));
    // A session that resumes has made the calls its transcript holds.
    let mcpCalls: McpCallBudget | undefined;
    const callLimit: InlineExtension = {
      name: "stageflow-mcp-call-limit",
      factory: (pi) => {
        pi.on("tool_call", async (event) => {
          if (!isMcpTool(event.toolName)) return undefined;
          mcpCalls ??= createMcpCallBudget(undefined, mcpCallsIn(input.sessionManager, isMcpTool));
          const reason = mcpCalls.take();
          return reason === undefined ? undefined : { block: true, reason };
        });
      },
    };
    const assembled = await assemblePiSessionLoader({
      cwd: input.cwd,
      agentDir: input.agentDir,
      context: sessionContext,
      systemPrompt: input.systemPrompt,
      ...(input.systemPromptIncludesGuidance === true ? { systemPromptIncludesGuidance: true } : {}),
      leadingExtensions: [
        ...stripping,
        ...(attached.extensionFactories !== undefined || input.mcp?.hostTools === true ? [callLimit] : []),
        ...(input.leadingExtensions?.(contextWiring) ?? []),
      ],
      attached,
      ...(input.extensionPaths !== undefined && input.extensionPaths.length > 0
        ? { additionalExtensionPaths: input.extensionPaths }
        : {}),
      ...(input.skillPaths !== undefined ? { additionalSkillPaths: input.skillPaths } : {}),
      ...(attached.extensionFactories !== undefined && servers !== undefined
        ? { warmMcp: { servers, cwd: input.cwd, owner: input.owner } }
        : {}),
    });
    if (!assembled.ok) {
      await cleanup();
      const failure = assembled.failure;
      if (failure.kind === "mcp_warm_failed") {
        return fail({ kind: "mcp_failed", message: errorText(failure.error), error: failure.error });
      }
      if (failure.kind === "mcp_metadata_missing") {
        return fail({
          kind: "mcp_failed",
          message: `MCP tool metadata unavailable for: ${Object.keys(servers ?? {}).join(", ")}`,
        });
      }
      return fail({
        kind: "extension_load_failed",
        message: `Failed to load Pi extension(s): ${failure.detail}`,
        detail: failure.detail,
      });
    }
    const loader = assembled.loader;
    mcpLoader = loader;
    const spec = await input.tools({ loader, wiring: contextWiring, mcpAttached: attached.extensionFactories !== undefined });
    if (typeof spec === "string") {
      await cleanup();
      return fail({ kind: "tools_rejected", message: spec });
    }
    for (const name of spec.mcpTools ?? []) hostMcpTools.add(name);
    // Pi keeps each built-in's allowlist slot but runs the last custom tool with the same name; caller customs must follow builtins.
    const { executor, env, readonlyDir, missingFileGuidance, workspaceLabel, missingFileHint } = spec.builtins;
    const customTools: ToolDefinition[] = [
      ...createStageFileTools({
        executor: env !== undefined ? withExecEnv(executor, env) : executor,
        ...(readonlyDir !== undefined ? { readonlyDir } : {}),
        ...(missingFileGuidance !== undefined ? { missingFileGuidance } : {}),
        ...(workspaceLabel !== undefined ? { workspaceLabel } : {}),
        ...(missingFileHint !== undefined ? { missingFileHint } : {}),
      }),
      ...spec.custom,
    ];
    const toolNames = [...spec.names, ...contextWiring.toolNames.filter((name) => !spec.names.includes(name))];

    const created = await createPiAgentSession({
      cwd: input.cwd,
      agentDir: input.agentDir,
      modelRuntime,
      tools: toolNames,
      customTools,
      resourceLoader: loader,
      sessionManager: input.sessionManager,
      settingsManager,
    });
    const live = created.session;
    session = live;
    const probe = attachProviderProbe(live);
    input.onSessionCreated?.(live);

    const usage = input.usage ?? emptyStageUsage();
    let stepUsage: StageUsage | undefined;
    unsubscribe = live.subscribe((event) => {
      const raw = event as unknown as { type?: unknown; message?: unknown };
      for (const ledger of stepUsage !== undefined ? [usage, stepUsage] : [usage]) {
        if (raw.type === "message_end") addAssistantMessageUsage(ledger, raw.message);
        if (raw.type === "compaction_end") {
          addCompactionUsage(ledger, live.model?.id, event as unknown as CompactionEndSessionEvent);
        }
      }
      input.onEvent?.(event, live);
    });

    await live.bindExtensions({});
    if (attached.connecting !== undefined) {
      try {
        await attached.connecting;
      } catch (error) {
        await cleanup();
        return fail({ kind: "mcp_connect_failed", message: errorText(error) });
      }
    }

    const resolveModel = (modelRef: string) => {
      const resolved = resolveCliModel({ cliModel: modelRef, modelRuntime });
      if (resolved.error || !resolved.model) {
        return { ok: false as const, message: resolved.error ?? `Model not found: ${modelRef}` };
      }
      const remapped = modelRemap(modelRef, resolved.model, resolved.thinkingLevel);
      return {
        ok: true as const,
        model: resolved.model,
        thinkingLevel: resolved.thinkingLevel,
        ...(remapped !== undefined ? { remapped } : {}),
      };
    };
    const applyModel = async (resolved: {
      model: NonNullable<AgentSession["model"]>;
      thinkingLevel?: string;
      remapped?: ModelRemap;
    }) => {
      const cap = input.openRouterMaxTokens ?? readOpenRouterMaxTokens(process.env);
      // Pi stores models.json on the private ModelRuntime.config field; a rename would drop an override above the cap.
      const overridden = openRouterOverrideMaxTokens(
        modelRuntime as unknown as {
          config?: { getProvider?: (id: string) => { modelOverrides?: Record<string, { maxTokens?: number }> } | undefined };
        },
        resolved.model,
      );
      await live.setModel(overridden !== undefined ? resolved.model : capOpenRouterOutput(resolved.model, cap));
      const thinkingLevel = (resolved.thinkingLevel ?? input.defaultThinkingLevel) as
        | Parameters<AgentSession["setThinkingLevel"]>[0]
        | undefined;
      if (thinkingLevel) live.setThinkingLevel(thinkingLevel);
      return {
        model: resolved.model.id,
        ref: `${resolved.model.provider}/${resolved.model.id}`,
        ...(thinkingLevel ? { thinkingLevel } : {}),
        ...(resolved.remapped !== undefined ? { remapped: resolved.remapped } : {}),
      };
    };
    const resolved = resolveModel(input.modelRef);
    if (!resolved.ok) {
      await cleanup();
      return fail({ kind: "model_not_found", message: resolved.message });
    }
    try {
      // Apply first: `onResolvedModel?.(await applyModel(...))` would skip the switch for callers with no callback.
      const applied = await applyModel(resolved);
      await input.onResolvedModel?.(applied);
    } catch (error) {
      await cleanup();
      return fail({ kind: "set_model_failed", message: errorText(error) });
    }

    let closed = false;
    const step: SessionStep = {
      session: live,
      sessionManager: input.sessionManager,
      modelRuntime,
      toolNames,
      usage,
      providerFailure: () => probe.lastFailure(),
      async selectModel(modelRef) {
        const next = resolveModel(modelRef);
        if (!next.ok) throw new Error(next.message);
        return applyModel(next);
      },
      async run(next, options) {
        const signal = options?.signal;
        const own = emptyStageUsage();
        stepUsage = own;
        const onAbort = () => void live.abort();
        signal?.addEventListener("abort", onAbort, { once: true });
        try {
          if (signal?.aborted) return { usage: own, aborted: true };
          if ("prompt" in next) await live.prompt(next.prompt);
          else await live.agent.continue();
          return { usage: own, aborted: signal?.aborted === true };
        } finally {
          signal?.removeEventListener("abort", onAbort);
          if (stepUsage === own) stepUsage = undefined;
        }
      },
      abort: () => live.abort(),
      resetMcpCalls() {
        mcpCalls ??= createMcpCallBudget();
        mcpCalls.reset();
      },
      async shutdown() {
        if (closed) return;
        closed = true;
        await cleanup();
      },
    };
    return { ok: true, step };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

/** Open a session, run one step and shut it down. */
export async function runSessionStep(
  input: SessionStepInput & { run: SessionStepRun; signal?: AbortSignal },
): Promise<
  | { ok: true; result: SessionStepResult; usage: StageUsage; messages: AgentSession["messages"] }
  | { ok: false; failure: SessionStepFailure }
> {
  const opened = await openSessionStep(input);
  if (!opened.ok) return opened;
  const { step } = opened;
  try {
    const result = await step.run(input.run, input.signal !== undefined ? { signal: input.signal } : {});
    return { ok: true, result, usage: step.usage, messages: [...step.session.messages] };
  } finally {
    await step.shutdown();
  }
}
