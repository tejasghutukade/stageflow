import { getRequestOwner } from "../owner/context.js";
/**
 * Live Pi-backed OperatorAgentModel for Workshop Author.
 *
 * Pi backend behind AgentPort; the session opens through `openSessionStep` with a refusing executor. Not a StagePort.
 * Workshop tools only —
 * resolveWorkshopToolNames / assertWorkshopToolsExcludeDiskShell. Durable Pi
 * session per host tool-context (R7). Restart: new Pi + transcript replay (KTD7).
 */
import { mkdir } from "node:fs/promises";
import path from "node:path";
import {
  type AgentSession,
  defineTool,
  type ModelRuntime,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import { prepareProviderForSession } from "../agent/piSessionAssembly.js";
import { resolveWorkshopToolNames } from "../agent/piSessionFactory.js";
import { openSessionStep } from "../agent/sessionStep.js";
import {
  cursorBridgePrompt,
  cursorCredentialMissingReason,
  isCursorModelRef,
  cursorKeyEnv,
  readCursorApiKey,
} from "../agent/cursorProvider.js";
import { findProviderSupport } from "../agent/providerSupport.js";
import "../agent/cursorProvider.js";
import { logger as rootLogger } from "../logging/logger.js";
import type { McpToolDeps } from "../mcp/deps.js";
import { createHostModelAccess } from "../models/localModelAccess.js";
import type { ModelAccess } from "../models/modelAccess.js";
import type { OwnerScope } from "../owner/ownerScope.js";
import { globalStageflowHome } from "../project/globalHome.js";
import {
  isUsableAuthFile,
  resolveCredentialBinding,
} from "../runtime/credentialBinding.js";
import { createRefusingToolExecutor } from "../toolExecutor/refusing.js";
import { resolveWorkshopModel } from "../workshop/modelSettings.js";
import type { WorkshopPinCoordinator } from "../workshop/workshopPin.js";
import {
  createOperatorAgentHost,
  invokeProfileTool,
  type OperatorAgentModel,
  type OperatorAgentModelTurn,
} from "./host.js";
import {
  AGENT_AUTHOR_PROFILE_ID,
  agentAuthorBridgeHint,
  createAgentAuthorProfile,
  formatAgentAuthorTurnPrompt,
} from "./profiles/agentAuthor.js";
import { createStageflowGuideProfile } from "./profiles/stageflowGuide.js";
import {
  createWorkshopAuthorProfile,
  type WorkshopAuthorProfileOptions,
} from "./profiles/workshopAuthor.js";
import { readDraftFromContext } from "./draftContext.js";
import { operatorAwait } from "./operatorEffect.js";
import type {
  OperatorAgentHost,
  OperatorAgentProfile,
  OperatorAgentSessionEvent,
  OperatorAgentTool,
  OperatorAgentToolContext,
  OperatorAgentToolResult,
  WorkshopToolActivityUpdate,
} from "./types.js";

export type WorkshopTranscriptSeedMessage = {
  role: string;
  text: string;
};

export type PiOperatorAgentModelOptions = {
  cwd: string;
  /** Owner of operator-agent model sessions. */
  owner: OwnerScope;
  /** Sealed Pi agent dir; defaults under `$STAGEFLOW_HOME/workshop/agent`. */
  agentDir?: string;
  /** Override credential auth.json; defaults via resolveCredentialBinding(cwd). */
  authPath?: string;
  /** Host-owned model access. When absent, the local implementation is created for this model. */
  modelAccess?: ModelAccess;
  /** Model id; defaults via resolveWorkshopModel. */
  model?: string | null;
  settingsDefault?: string | null;
  profileDefault?: string | null;
  /**
   * Optional directory for durable Pi session JSONL (new file each process;
   * restart still uses new Pi + replay — KTD7).
   */
  piSessionDir?: string;
  /** Test seam: inject session construction. */
  openPiSession?: (
    input: PiOperatorOpenSessionInput,
  ) => Promise<PiOperatorSessionHandle>;
  /** Test seam: skip live auth / model resolution. */
  resolveModelId?: () => string;
  /** OpenRouter session output cap. Default: Host env, else 32768. `0` leaves Pi's catalog limit. */
  openRouterMaxTokens?: number;
};

export type PiOperatorOpenSessionInput = {
  cwd: string;
  agentDir: string;
  systemPrompt: string;
  toolNames: string[];
  customTools: ReturnType<typeof defineTool>[];
  modelId: string;
  authPath: string;
  owner: OwnerScope;
  /** Set only when the caller pinned an auth.json; otherwise model access resolves it. */
  binding?: { authPath: string };
  piSessionDir?: string;
  openRouterMaxTokens?: number;
};

export type PiOperatorSessionHandle = {
  session: Pick<
    AgentSession,
    | "prompt"
    | "subscribe"
    | "dispose"
    | "bindExtensions"
    | "setModel"
    | "setThinkingLevel"
  > & {
    agent?: { state: { messages: unknown } };
    abort?: AgentSession["abort"];
  };
  sessionManager: {
    appendCustomMessageEntry: SessionManager["appendCustomMessageEntry"];
    buildSessionContext: SessionManager["buildSessionContext"];
    getSessionId: SessionManager["getSessionId"];
  };
  restoreProvider?: () => void;
  shutdown: () => Promise<void>;
  piSessionId: string;
  /** Extension paths loaded when this Pi session was opened. Absent on test doubles. */
  extensionPaths?: readonly string[];
  /** Switch the live Pi model before the next prompt. No-op when unchanged. */
  applyModel?: (modelId: string) => Promise<void>;
};

export function sessionNeedsExtensionReload(
  loaded: readonly string[] | undefined,
  needed: readonly string[],
): boolean {
  if (loaded === undefined) return false;
  const have = new Set(loaded);
  return needed.some((extensionPath) => !have.has(extensionPath));
}

function extensionPathsForModel(modelId: string): string[] {
  const provider = findProviderSupport(modelId);
  if (!provider) return [];
  const prepared = provider.prepare(modelId);
  if (prepared.error) return [];
  return prepared.extensionPaths;
}

export type PiOperatorAgentModel = OperatorAgentModel & {
  prepareRestart(input: {
    tools: OperatorAgentToolContext;
    profile: OperatorAgentProfile;
    transcript: readonly WorkshopTranscriptSeedMessage[];
  }): Promise<void>;
  releaseTools(tools: OperatorAgentToolContext): Promise<void>;
  dispose(): Promise<void>;
  getPiSessionId(tools: OperatorAgentToolContext): string | undefined;
};

const workshopLog = rootLogger.child({ component: "workshop" });

export function workshopToolLogFields(
  args: Record<string, unknown>,
  result?: OperatorAgentToolResult,
): Record<string, unknown> {
  const body = args.body;
  const fields: Record<string, unknown> = {
    argKeys: Object.keys(args),
    id: typeof args.id === "string" ? args.id : undefined,
    bodyType:
      body === undefined ? "missing" : Array.isArray(body) ? "array" : typeof body,
  };
  if (body !== null && typeof body === "object" && !Array.isArray(body)) {
    fields.bodyKeys = Object.keys(body);
  }
  if (typeof body === "string") {
    fields.bodyChars = body.length;
    fields.bodyIgnored = true;
  }
  if (result) {
    fields.ok = result.ok;
    if (result.error) fields.error = result.error;
    try {
      fields.resultBytes = JSON.stringify(result).length;
    } catch {
      fields.resultBytes = -1;
    }
  }
  return fields;
}

export function workshopToolActivity(
  id: string,
  name: string,
  phase: "start" | "done",
  args: Record<string, unknown>,
  result?: OperatorAgentToolResult,
): WorkshopToolActivityUpdate {
  const target = typeof args.id === "string" ? args.id : undefined;
  const base = { id, name, ...(target ? { target } : {}) };
  if (phase === "start") return { ...base, status: "running" };
  if (!result?.ok) {
    return {
      ...base,
      status: "error",
      errorMessage: result?.error ?? "unknown error",
    };
  }
  return { ...base, status: "complete" };
}

function workshopContextBuildId(context: unknown): string | undefined {
  if (
    context !== null &&
    typeof context === "object" &&
    "buildId" in context &&
    typeof (context as { buildId?: unknown }).buildId === "string"
  ) {
    const buildId = (context as { buildId: string }).buildId.trim();
    return buildId || undefined;
  }
  return undefined;
}

function workshopAgentDir(): string {
  return path.join(globalStageflowHome(), "workshop", "agent");
}

function toolResultContent(result: OperatorAgentToolResult): {
  content: Array<{ type: "text"; text: string }>;
  details: OperatorAgentToolResult;
  isError?: boolean;
} {
  const text = JSON.stringify(result);
  return {
    content: [{ type: "text" as const, text }],
    details: result,
    ...(result.ok ? {} : { isError: true }),
  };
}

function buildWorkshopCustomTools(
  profileTools: OperatorAgentTool[],
  getProfile: () => OperatorAgentProfile,
  getTools: () => OperatorAgentToolContext,
  onToolResult: (name: string, result: OperatorAgentToolResult) => void,
  reportActivity: (update: WorkshopToolActivityUpdate) => void,
): ReturnType<typeof defineTool>[] {
  return profileTools.map((tool) =>
    defineTool({
      name: tool.name,
      label: tool.name,
      description: tool.description,
      parameters: tool.parameters,
      constrainedSampling: { type: "json_schema", strict: "prefer" },
      execute: async (_toolCallId: string, params: unknown) => {
        const args =
          params !== null && typeof params === "object" && !Array.isArray(params)
            ? (params as Record<string, unknown>)
            : {};
        workshopLog.info(
          "workshop.tool.start",
          tool.name,
          workshopToolLogFields(args),
        );
        const callId =
          typeof _toolCallId === "string" && _toolCallId
            ? _toolCallId
            : `${tool.name}-${Date.now()}`;
        const pinnedBuildId = workshopContextBuildId(getTools().getContext());
        reportActivity({
          ...workshopToolActivity(callId, tool.name, "start", args),
          ...(pinnedBuildId ? { buildId: pinnedBuildId } : {}),
          args,
        });
        const result = await invokeProfileTool(
          getProfile(),
          tool.name,
          args,
          getTools(),
        );
        const fields = workshopToolLogFields(args, result);
        if (result.ok) {
          workshopLog.info("workshop.tool.done", tool.name, fields);
        } else {
          workshopLog.warn("workshop.tool.done", tool.name, fields);
        }
        const update = workshopToolActivity(
          callId,
          tool.name,
          "done",
          args,
          result,
        );
        const doneBuildId = workshopContextBuildId(getTools().getContext());
        if (result.ok) {
          const draft = readDraftFromContext(getTools().getContext());
          reportActivity({
            ...update,
            draft,
            ...(doneBuildId ? { buildId: doneBuildId } : {}),
            result: result.content,
          });
        } else {
          reportActivity({
            ...update,
            ...(doneBuildId ? { buildId: doneBuildId } : {}),
          });
        }
        onToolResult(tool.name, result);
        return toolResultContent(result);
      },
    }),
  );
}

function formatTranscriptReplay(
  transcript: readonly WorkshopTranscriptSeedMessage[],
): string {
  const lines = transcript
    .filter((m) => typeof m.text === "string" && m.text.trim())
    .map((m) => `${m.role}: ${m.text.trim()}`);
  return [
    "Prior Workshop Author conversation (restored after host restart).",
    "Continue from this context; do not re-ask questions already answered.",
    "",
    ...lines,
  ].join("\n");
}

function processDataAuthPath(): string {
  return path.join(globalStageflowHome(), "agent", "auth.json");
}

function authNotConfiguredError(authPath: string): Error {
  const dataAuth = processDataAuthPath();
  const unusedDataFile =
    path.resolve(dataAuth) !== path.resolve(authPath) &&
    isUsableAuthFile(dataAuth)
      ? " A usable agent/auth.json in the process data directory (STAGEFLOW_HOME) is not used."
      : "";
  return new Error(
    `Workshop Author provider auth is not configured (agent/auth.json in the credential home, STAGEFLOW_CREDENTIAL_HOME, is missing or empty).${unusedDataFile} Configure credentials via \`sf providers\` / the operator console Providers page, then retry.`,
  );
}

function syncAgentMessages(
  session: PiOperatorSessionHandle["session"],
  sessionManager: PiOperatorSessionHandle["sessionManager"],
): void {
  if (session.agent?.state) {
    session.agent.state.messages = sessionManager.buildSessionContext().messages;
  }
}

function extractAssistantText(message: {
  role?: string;
  content?: unknown;
}): string | undefined {
  if (message.role !== "assistant") return undefined;
  const content = message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;
  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const b = block as { type?: string; text?: string };
    if (b.type === "text" && typeof b.text === "string") parts.push(b.text);
  }
  return parts.length > 0 ? parts.join("") : undefined;
}

export async function openDefaultPiSession(
  input: PiOperatorOpenSessionInput,
  modelAccess: ModelAccess,
): Promise<PiOperatorSessionHandle> {
  return operatorAwait(() => openDefaultPiSessionWork(input, modelAccess));
}

/** Operator, Workshop and Guide sessions have no file or shell tools; this executor refuses any that get named. */
export const OPERATOR_EXECUTOR_REFUSAL =
  "The operator agent has no file or shell tools.";

async function openDefaultPiSessionWork(
  input: PiOperatorOpenSessionInput,
  modelAccess: ModelAccess,
): Promise<PiOperatorSessionHandle> {
  const provider = findProviderSupport(input.modelId);
  if (!provider && !isUsableAuthFile(input.authPath)) {
    throw authNotConfiguredError(input.authPath);
  }
  const preparedProvider = prepareProviderForSession(provider, input.modelId);
  if (!preparedProvider.ok) {
    throw new Error(preparedProvider.error);
  }
  const additionalExtensionPaths = preparedProvider.extensionPaths;
  const restoreProvider = preparedProvider.restore;

  let opened: Awaited<ReturnType<typeof openSessionStep>>;
  try {
    await mkdir(input.agentDir, { recursive: true });
    if (input.piSessionDir) {
      await mkdir(input.piSessionDir, { recursive: true });
    }
    const sessionManager = input.piSessionDir
      ? SessionManager.create(input.cwd, input.piSessionDir)
      : SessionManager.inMemory(input.cwd);
    opened = await openSessionStep({
      owner: input.owner,
      purpose: "operator",
      modelAccess,
      ...(input.binding ? { binding: input.binding } : {}),
      modelRef: input.modelId,
      cwd: input.cwd,
      agentDir: input.agentDir,
      sessionManager,
      systemPrompt: input.systemPrompt,
      context: { workingState: true },
      extensionPaths: additionalExtensionPaths,
      onModelRuntime: (runtime) => applyCursorRuntimeKey(runtime, input.modelId, input.owner),
      ...(input.openRouterMaxTokens !== undefined ? { openRouterMaxTokens: input.openRouterMaxTokens } : {}),
      tools: () => ({
        names: input.toolNames,
        custom: input.customTools,
        builtins: {
          executor: createRefusingToolExecutor({
            owner: input.owner,
            id: `operator:${sessionManager.getSessionId()}`,
            root: input.cwd,
            reason: OPERATOR_EXECUTOR_REFUSAL,
          }),
        },
      }),
    });
  } catch (err) {
    restoreProvider?.();
    throw err;
  }
  if (!opened.ok) {
    restoreProvider?.();
    throw new Error(opened.failure.message);
  }
  const { step } = opened;

  let currentModelId = input.modelId;
  const applyModel = async (modelId: string): Promise<void> => {
    if (modelId === currentModelId) return;
    await applyCursorRuntimeKey(step.modelRuntime, modelId, input.owner);
    const nextProvider = findProviderSupport(modelId);
    if (nextProvider) {
      const prepared = nextProvider.prepare(modelId);
      if (prepared.error) {
        throw new Error(prepared.error);
      }
    }
    await step.selectModel(modelId);
    currentModelId = modelId;
  };

  return {
    session: step.session,
    sessionManager: step.sessionManager,
    restoreProvider,
    piSessionId: step.sessionManager.getSessionId(),
    extensionPaths: additionalExtensionPaths,
    applyModel,
    shutdown: async () => {
      await step.shutdown();
      restoreProvider?.();
    },
  };
}

async function applyCursorRuntimeKey(
  runtime: ModelRuntime,
  modelId: string,
  owner: OwnerScope,
): Promise<void> {
  if (!isCursorModelRef(modelId)) return;
  const key = await readCursorApiKey(cursorKeyEnv(owner), undefined, owner);
  if (!key) throw new Error(cursorCredentialMissingReason());
  await runtime.setRuntimeApiKey("cursor", key);
}

type BoundPiState = {
  handle: PiOperatorSessionHandle;
  profileId: string;
  profile: OperatorAgentProfile;
  tools: OperatorAgentToolContext;
  toolEvents: OperatorAgentSessionEvent[];
  reportActivity?: (update: WorkshopToolActivityUpdate) => void;
  started: boolean;
  replayed: boolean;
};

/**
 * Pi OperatorAgentModel: durable session per host tool-context, Workshop tools only.
 */
export function createPiOperatorAgentModel(
  options: PiOperatorAgentModelOptions,
): PiOperatorAgentModel {
  const cwd = options.cwd;
  const agentDir = options.agentDir ?? workshopAgentDir();
  const modelAccess = options.modelAccess ?? createHostModelAccess();
  const openPiSession =
    options.openPiSession ??
    ((input: PiOperatorOpenSessionInput) =>
      openDefaultPiSession(
        {
          ...input,
          ...(options.openRouterMaxTokens !== undefined ? { openRouterMaxTokens: options.openRouterMaxTokens } : {}),
        },
        modelAccess,
      ));
  const bindings = new WeakMap<OperatorAgentToolContext, BoundPiState>();
  const activeTools = new Set<OperatorAgentToolContext>();

  function resolveAuthPath(): string {
    if (options.authPath) return options.authPath;
    return resolveCredentialBinding(cwd).authPath;
  }

  function resolveModelId(): string {
    if (options.resolveModelId) return options.resolveModelId();
    return resolveWorkshopModel({
      sessionOverride: options.model,
      settingsDefault: options.settingsDefault,
      profileDefault: options.profileDefault,
    });
  }

  async function ensureBound(
    profile: OperatorAgentProfile,
    tools: OperatorAgentToolContext,
    modelId?: string,
  ): Promise<BoundPiState> {
    const existing = bindings.get(tools);
    if (existing && existing.profileId === profile.id) {
      const reload =
        modelId !== undefined &&
        sessionNeedsExtensionReload(
          existing.handle.extensionPaths,
          extensionPathsForModel(modelId),
        );
      if (!reload) {
        existing.profile = profile;
        existing.tools = tools;
        if (modelId && existing.handle.applyModel) {
          const applyModel = existing.handle.applyModel;
          await operatorAwait(() => applyModel(modelId));
        }
        return existing;
      }
    }
    if (existing) {
      await operatorAwait(() => existing.handle.shutdown());
      bindings.delete(tools);
    }

    const bindingHolder: {
      current: BoundPiState | null;
    } = { current: null };

    const toolNames = resolveWorkshopToolNames(profile.tools.map((t) => t.name));
    const customTools = buildWorkshopCustomTools(
      profile.tools,
      () => {
        if (!bindingHolder.current) {
          throw new Error("Workshop Pi profile not bound");
        }
        return bindingHolder.current.profile;
      },
      () => {
        if (!bindingHolder.current) {
          throw new Error("Workshop Pi tool context not bound");
        }
        return bindingHolder.current.tools;
      },
      (name, result) => {
        if (!bindingHolder.current) return;
        bindingHolder.current.toolEvents.push({
          type: "tool_result",
          name,
          result,
        });
      },
      (status) => {
        bindingHolder.current?.reportActivity?.(status);
      },
    );

    const handle = await operatorAwait(() =>
      openPiSession({
        cwd,
        agentDir,
        systemPrompt: profile.resolvePlaybook?.() ?? profile.playbook,
        toolNames,
        customTools,
        modelId: modelId ?? resolveModelId(),
        authPath: resolveAuthPath(),
        owner: options.owner,
        ...(options.authPath ? { binding: { authPath: options.authPath } } : {}),
        ...(options.piSessionDir ? { piSessionDir: options.piSessionDir } : {}),
      }),
    );

    const binding: BoundPiState = {
      handle,
      profileId: profile.id,
      profile,
      tools,
      toolEvents: [],
      started: true,
      replayed: false,
    };
    bindingHolder.current = binding;
    bindings.set(tools, binding);
    activeTools.add(tools);
    return binding;
  }

  async function releaseTools(tools: OperatorAgentToolContext): Promise<void> {
    const state = bindings.get(tools);
    if (!state) return;
    bindings.delete(tools);
    activeTools.delete(tools);
    await state.handle.shutdown();
  }

  const model: PiOperatorAgentModel = {
    async prepareRestart({ tools, profile, transcript }) {
      const state = await operatorAwait(() => ensureBound(profile, tools));
      if (state.replayed || transcript.length === 0) return;
      state.handle.sessionManager.appendCustomMessageEntry(
        "stageflow.workshop_transcript_replay",
        formatTranscriptReplay(transcript),
        true,
        { messageCount: transcript.length },
      );
      syncAgentMessages(state.handle.session, state.handle.sessionManager);
      state.replayed = true;
    },

    async complete({ profile, message, contextSnapshot, tools, onDelta, onActivity, modelId }) {
      let state: BoundPiState;
      try {
        state = await operatorAwait(() => ensureBound(profile, tools, modelId));
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          events: [{ type: "error", message: msg }],
        };
      }

      state.profile = profile;
      state.tools = tools;
      state.toolEvents = [];
      state.reportActivity = onActivity;
      workshopLog.info("workshop.turn.start", "prompt", {
        modelId,
        chars: message.length,
      });

      const events: OperatorAgentSessionEvent[] = [];
      let assistantText = "";
      // Pi's prompt() returns normally when a model call ends with stopReason "error" (a refused or failed call). The
      // latest assistant message's error is kept; a later message that succeeds (a Pi retry) clears it.
      let modelError: string | undefined;

      const unsubscribe = state.handle.session.subscribe((event) => {
        const e = event as {
          type?: string;
          assistantMessageEvent?: { type?: string; delta?: string };
          message?: { role?: string; content?: unknown; stopReason?: string; errorMessage?: string };
        };
        if (e.type === "message_update") {
          const ame = e.assistantMessageEvent;
          if (ame?.type === "text_delta" && typeof ame.delta === "string") {
            assistantText += ame.delta;
            onDelta?.(ame.delta);
          }
          return;
        }
        if (e.type === "message_end" && e.message) {
          if (e.message.role === "assistant") {
            modelError = e.message.stopReason === "error" ? (e.message.errorMessage?.trim() || "The model call failed.") : undefined;
          }
          const text = extractAssistantText(e.message);
          if (text && !assistantText) {
            assistantText = text;
          }
        }
      });

      const toolNames = profile.tools.map((tool) => tool.name);
      let prompt = message;
      if (profile.id === AGENT_AUTHOR_PROFILE_ID) {
        prompt = formatAgentAuthorTurnPrompt(message, contextSnapshot);
        prompt = `${prompt}\n\n${agentAuthorBridgeHint(toolNames)}`;
        if (modelId && isCursorModelRef(modelId) && toolNames.length > 0) {
          const aliasLines = toolNames.map(
            (name) => `- pi__${name} (playbook name: ${name})`,
          );
          prompt = `${prompt}\n${aliasLines.join("\n")}`;
        }
      } else {
        prompt = cursorBridgePrompt(prompt, modelId, toolNames);
      }

      try {
        await state.handle.session.prompt(prompt);
      } catch (err) {
        unsubscribe();
        const msg = err instanceof Error ? err.message : String(err);
        workshopLog.error("workshop.turn.done", msg, { modelId });
        return {
          events: [
            ...state.toolEvents,
            { type: "error", message: msg },
          ],
        };
      }
      unsubscribe();
      workshopLog.info("workshop.turn.done", "prompt", {
        modelId,
        toolCalls: state.toolEvents.length,
        textChars: assistantText.length,
      });

      for (const toolEvent of state.toolEvents) {
        events.push(toolEvent);
      }
      // A refused or failed model call fails the turn, as it fails a project agent's turn, instead of passing as a
      // reply with no text.
      if (modelError !== undefined) {
        workshopLog.error("workshop.turn.model_error", modelError, { modelId });
        events.push({ type: "error", message: `The model call failed: ${modelError}` });
        return { events } satisfies OperatorAgentModelTurn;
      }
      if (assistantText.trim()) {
        events.push({
          type: "message",
          role: "assistant",
          text: assistantText,
        });
      }
      return { events } satisfies OperatorAgentModelTurn;
    },

    releaseTools,

    async dispose() {
      const pending = [...activeTools];
      activeTools.clear();
      for (const tools of pending) {
        const state = bindings.get(tools);
        bindings.delete(tools);
        if (state) await state.handle.shutdown();
      }
    },

    getPiSessionId(tools) {
      return bindings.get(tools)?.handle.piSessionId;
    },

    async abort(tools) {
      const session = bindings.get(tools)?.handle.session;
      if (!session?.abort) return;
      workshopLog.info("workshop.turn.abort", "abort");
      await session.abort();
    },
  };

  return model;
}

export type LiveWorkshopOperatorHostOptions = WorkshopAuthorProfileOptions &
  PiOperatorAgentModelOptions & {
    /** When set, Guide can call the Stageflow catalog. Without it, Guide only talks. */
    guideDeps?: McpToolDeps;
    /** Same signal as agent chat HTML cards: offer live.html only when visitors can reach the sandbox. */
    guideHtmlCardsAvailable?: boolean | (() => boolean);
    workshopPin?: WorkshopPinCoordinator;
  };

export function createLiveWorkshopOperatorHost(
  options: LiveWorkshopOperatorHostOptions,
): OperatorAgentHost {
  const {
    cwd,
    agentDir,
    authPath,
    modelAccess,
    model,
    settingsDefault,
    profileDefault,
    piSessionDir,
    openPiSession,
    resolveModelId,
    retriever,
    projectRoot,
    guideDeps,
    guideHtmlCardsAvailable,
    workshopPin,
  } = options;

  return createOperatorAgentHost(
    createPiOperatorAgentModel({
      cwd,
      owner: options.owner,
      ...(agentDir !== undefined ? { agentDir } : {}),
      ...(authPath !== undefined ? { authPath } : {}),
      ...(modelAccess !== undefined ? { modelAccess } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(settingsDefault !== undefined ? { settingsDefault } : {}),
      ...(profileDefault !== undefined ? { profileDefault } : {}),
      ...(piSessionDir !== undefined ? { piSessionDir } : {}),
      ...(openPiSession !== undefined ? { openPiSession } : {}),
      ...(resolveModelId !== undefined ? { resolveModelId } : {}),
      ...(options.openRouterMaxTokens !== undefined ? { openRouterMaxTokens: options.openRouterMaxTokens } : {}),
    }),
    [
      createWorkshopAuthorProfile({
        retriever,
        ...(projectRoot !== undefined ? { projectRoot } : {}),
        ...(guideDeps ? { hostStore: guideDeps.store } : {}),
      }),
      createAgentAuthorProfile(),
      createStageflowGuideProfile(guideDeps, { htmlCardsAvailable: guideHtmlCardsAvailable }),
    ],
    {
      ...(workshopPin ? { workshopPin } : {}),
      ...(guideDeps?.memories ? { memories: guideDeps.memories.store } : {}),
      ...(guideDeps?.catalogDefinitions?.enabled
        ? {
            catalogWrite: <T>(root: string, run: () => Promise<T>) =>
              guideDeps.catalogDefinitions!.write(getRequestOwner(), root, run),
          }
        : {}),
    },
  );
}
