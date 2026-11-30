/**
 * Pi implementation of StagePort.
 *
 * One stage = one `createAgentSession` (single-shot SDK path, not
 * AgentSessionRuntime / interactive / RPC). The session is sealed from host
 * and global Pi resources. The stage assignment is the system prompt. Opt-in
 * checkout AGENTS.md is extra text; the sealed loader stays off. Operator credentials come from
 * `openModelRuntime` with the factory-resolved binding
 * (`~/.stageflow/agent/auth.json`).
 *
 * Extension-backed providers (e.g. Cursor via pi-cursor-sdk) plug in through
 * `StageProviderSupport` — see `providerSupport.ts` / `cursorProvider.ts`.
 * Built-in providers (anthropic, openai, …) need no support module: sealed
 * session + resolveCliModel after bindExtensions is enough.
 *
 * Lifecycle: create persisted session under the stage workspace →
 * bindExtensions → setModel → `prompt()` → bounded abort + `dispose()` in
 * finally (session file is kept). Stage completion is signaled only by
 * `emit_stage_envelope` returning `terminate: true` (do not abort from
 * inside the tool — that deadlocks bridges that wait on the tool result).
 *
 * HITL: `openStage` wires `AskOperatorWaitChannel` into a real StageHandle
 * (tool Promise → wait yield → deliverAnswer). Same-process prefers the live
 * channel; after process loss, open arms wait then `deliverAnswer` injects
 * via `injectOpaqueAnswerIntoSession` and continues. Missing/corrupt session
 * fails closed with `StageSessionReconstructError` (KTD7). Epic proving
 * vehicle: pipeline `plan-review-proving` (Pi live wait + console answers).
 *
 * `ask_operator` is registered on sealed stage sessions only when the stage
 * declares a non-empty `gate_kinds` list.
 */
import { existsSync } from "node:fs";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { BROWSER_SKILL_NAME } from "../config/builtinSkills.js";
import {
  type AgentSession,
  createBashToolDefinition,
  type ExtensionFactory,
  type InlineExtension,
  DefaultResourceLoader,
  defineTool,
  getAgentDir,
  type ModelRuntime,
  resolveCliModel,
  SessionManager,
  type SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { createLocalModelAccess } from "../models/localModelAccess.js";
import type { ModelAccess } from "../models/modelAccess.js";
import { LOCAL_OWNER } from "../owner/ownerScope.js";
import {
  hostLoginAttemptKey,
  omitFrozenHostLogin,
  readFrozenHostLoginServers,
} from "../config/hostLoginMcp.js";
import {
  STAGE_MCP_NATIVE_TOOLS_REASON,
  filterStageWorkerMcpToolNames,
  stageMcpAllowlistRestricts,
  stageMcpSessionToolName,
} from "../runtime/stageMcpHost.js";
import { callStageMcpTool, listStageMcpTools } from "../runtime/stageMcpWorker.js";
import { StageMcpError } from "../config/resolveStageMcpServers.js";
import {
  attachIsolatedMcp,
  STAGEFLOW_PI_MCP_EXTENSION_NAME,
  UNREQUESTED_MCP_ADAPTER_TOOLS,
} from "./piIsolatedMcp.js";
import { warmIsolatedMcpMetadata } from "./piIsolatedMcpProbe.js";
import {
  createToolOutputBudgetExtension,
  STAGEFLOW_TOOL_OUTPUT_EXTENSION_NAME,
} from "./toolOutputBudgetExtension.js";
import { TOOL_OUTPUT_ARTIFACT_DIR } from "./toolOutputSpill.js";
import { readCheckoutAgentsContext } from "./checkoutContext.js";
import {
  createPiAgentSession,
  createSealedResourceLoader,
} from "./piSessionFactory.js";
import { isAdvancingEnvelope } from "../envelope/check.js";
import { formatFeedbackLoopContext } from "../prompt/feedbackLoopContext.js";
import { formatPriorEnvelope } from "../prompt/priorEnvelope.js";
import type { StageRoots } from "../runtime/stageRoots.js";
import {
  attemptContext,
  noAttemptContext,
} from "../runtime/stageAttemptContext.js";
import {
  createEmitStageEnvelopeTool,
  type EmitCapture,
} from "../tools/emitStageEnvelope.js";
import {
  OPEN_CHANGE_APPROACH_INSTRUCTION,
  remindUntilEmitted,
  stageIndependencePolicy,
  type StageTurnSession,
} from "./stageTurnDriver.js";
import {
  createAskOperatorTool,
  type AskOperatorPrompt,
  type AskOperatorWaitBridge,
} from "../tools/askOperator.js";
import { createWriteStageArtifactTool } from "../tools/writeStageArtifact.js";
import {
  createSandboxBashTool,
  createSandboxEditTool,
  createSandboxFindTool,
  createSandboxGrepTool,
  createSandboxLsTool,
  createWorkingTreeFindTool,
  createWorkingTreeGrepTool,
  createWorkingTreeLsTool,
  createSandboxReadTool,
  createSandboxWriteTool,
} from "./sandboxPiTools.js";
import { createSendEmailTool } from "../tools/sendEmail.js";
import { createSendMessageTool } from "../tools/sendMessage.js";
import { createMemoryStoreBashDenyExtension } from "../memory/bashDeny.js";
import { memorySession } from "../tools/memoryTools.js";
import { createReplyEmailTool } from "../tools/replyEmail.js";
import { createGetEmailTool, createSearchEmailTool, createDownloadEmailAttachmentTool } from "../tools/readEmail.js";
import "./cursorProvider.js";
import { isCursorModelRef, readCursorApiKey } from "./cursorProvider.js";
import { stageFunctionCallPlace } from "../functions/stageCall.js";
import { cursorFunctionToolReason, functionCatalogRoot, resolveFunctionTools } from "../functions/toolCall.js";
import { Type } from "typebox";
import { findProviderSupport } from "./providerSupport.js";
import { mapSessionEventToActivity, readActivityVerbose, type StageActivityEvent } from "./activity.js";
import {
  createStageActivityObserver,
  type StageActivityObserver,
} from "./activityObserver.js";
import type {
  StagePort,
  OpaqueAnswer,
  StageHandle,
  StageHandleCloseOptions,
  StageHandleEvent,
  StageRunInput,
  StageRunResult,
  StageSessionMode,
} from "./port.js";
import { DEFAULT_STAGE_TIMEOUT_MS, runtimeStageId, runStageViaOpen } from "./port.js";
import type { StageGateKind } from "../types/stage.js";
import {
  addCompactionUsage,
  compactionActivityEvent,
  type CompactionEndSessionEvent,
} from "./compactionEvents.js";
import { addModelUsage, emptyStageUsage, type StageUsage } from "../types/usage.js";
import {
  TIMEOUT_ABORT_TOOL_RESULT,
  composeTimeoutResumePrompt,
  stageTimeoutReason,
} from "./stageTimeout.js";
import { globalStageflowHome } from "../project/globalHome.js";
import {
  isUsableAuthFile,
  STAGEFLOW_AGENT_AUTH_PATH_ENV,
} from "../runtime/credentialBinding.js";
import { SF_STAGE_WORKER } from "../runtime/stageWorkerProtocol.js";
import {
  durableRootFileToolDenial,
  STAGEFLOW_PATH_DENIED,
} from "../runstore/workspaceLayout.js";

export { STAGEFLOW_PATH_DENIED };
import { createPiSettingsManager } from "./piSettings.js";
import { createSessionContextWiring } from "../compaction/sessionWiring.js";
import { ASK_OPERATOR_TOOL_NAME, PUBLISH_ARTIFACT_TOOL_NAME } from "../tools/stageToolNames.js";
import { bindableFunctionsFromAttachments } from "../artifacts/bindable.js";
import { createPublishArtifactTool } from "../tools/publishArtifact.js";
import { genUiPublishPrompt } from "../genui/prompt.js";
import { WORKING_STATE_GUIDANCE } from "../compaction/workingState.js";
import { inProcessBrowserEnv, sandboxBrowserEnv } from "../runtime/sandboxContainer.js";
export { createSealedResourceLoader } from "./piSessionFactory.js";

export const STAGEFLOW_PATH_DENY_EXTENSION_NAME = "stageflow-path-deny";

const PATH_DENY_FILE_TOOLS = new Set(["read", "write", "edit", "grep", "find", "ls"]);

export function createDurableRootPathDenyExtension(options: {
  runWorkspaceDir: string;
  durableRoot: string;
  checkoutRoot?: string;
}): ExtensionFactory {
  const { runWorkspaceDir, durableRoot, checkoutRoot } = options;
  const allowlistedRoots =
    checkoutRoot !== undefined && checkoutRoot !== ""
      ? [checkoutRoot]
      : undefined;
  return (pi) => {
    pi.on("tool_call", async (event, ctx) => {
      if (!PATH_DENY_FILE_TOOLS.has(event.toolName)) {
        return undefined;
      }
      const rawPath = (event.input as { path?: unknown }).path;
      if (typeof rawPath !== "string" || rawPath.trim().length === 0) {
        return undefined;
      }
      const candidate = path.isAbsolute(rawPath)
        ? rawPath
        : path.resolve(ctx.cwd, rawPath);
      const reason = await durableRootFileToolDenial(
        candidate,
        runWorkspaceDir,
        durableRoot,
        allowlistedRoots,
      );
      if (reason !== undefined) {
        return { block: true, reason };
      }
      return undefined;
    });
  };
}
/**
 * Stage tool allowlist for sealed Pi sessions.
 * Includes `ask_operator` only when `gateKinds` is a non-empty list.
 * `write_stage_artifact` when registered (always, for bound and unbound —
 * bound/unbound only gates cwd / env bind).
 */
export function resolveStageToolNames(
  emitToolName: string,
  artifactToolName?: string,
  askOperatorToolName = ASK_OPERATOR_TOOL_NAME,
  gateKinds?: StageGateKind[],
  publishArtifact = false,
): string[] {
  const tools = [
    "read",
    "bash",
    "write",
    "edit",
    "grep",
    "find",
    "ls",
    emitToolName,
  ];
  if (Array.isArray(gateKinds) && gateKinds.length > 0) {
    tools.push(askOperatorToolName);
  }
  if (artifactToolName) {
    tools.push(artifactToolName);
  }
  if (publishArtifact) {
    tools.push(PUBLISH_ARTIFACT_TOOL_NAME);
  }
  return tools;
}

/**
 * In-process wait channel for `ask_operator` → StageHandle yield/deliver.
 * HITL `openStage` connects this via `setWaitHandler` + handle `deliverAnswer`.
 */
export class AskOperatorWaitChannel implements AskOperatorWaitBridge {
  private pending:
    | {
        prompt: AskOperatorPrompt;
        resolve: (answer: unknown) => void;
        reject: (err: unknown) => void;
      }
    | undefined;
  private onWait: ((prompt: AskOperatorPrompt) => void) | undefined;

  setWaitHandler(handler: (prompt: AskOperatorPrompt) => void): void {
    this.onWait = handler;
  }

  requestWait(prompt: AskOperatorPrompt): Promise<unknown> {
    const handler = this.onWait;
    if (!handler) {
      return Promise.reject(
        new Error(
          "ask_operator: Pi live wait channel not connected (openStage must setWaitHandler; use FakeAgent for scripted HITL)",
        ),
      );
    }
    if (this.pending) {
      return Promise.reject(
        new Error("ask_operator: wait already pending for this stage session"),
      );
    }
    return new Promise<unknown>((resolve, reject) => {
      this.pending = { prompt, resolve, reject };
      try {
        handler(prompt);
      } catch (err) {
        this.pending = undefined;
        reject(err);
      }
    });
  }

  deliverAnswer(answer: unknown): boolean {
    if (!this.pending) return false;
    const { resolve } = this.pending;
    this.pending = undefined;
    resolve(answer);
    return true;
  }

  rejectPending(reason: string): void {
    if (!this.pending) return;
    const { reject } = this.pending;
    this.pending = undefined;
    reject(new Error(reason));
  }

  get hasPending(): boolean {
    return this.pending !== undefined;
  }
}

/**
 * Bridge used when no StageHandle wait loop is connected.
 * Calling ask_operator fails closed instead of hanging the session.
 */
export function createUnconnectedAskWaitBridge(): AskOperatorWaitBridge {
  return {
    requestWait: async () => {
      throw new Error(
        "ask_operator: Pi live wait channel not connected (openStage must setWaitHandler; use FakeAgent for scripted HITL)",
      );
    },
  };
}

export type ConnectedAskWaitResume = {
  onDeliver: (answer: OpaqueAnswer) => void;
  continueRun: () => Promise<StageRunResult>;
};

export type ConnectedAskWaitStageHandleOptions = {
  stageId: string;
  askWaitChannel: AskOperatorWaitChannel;
  run: () => Promise<StageRunResult>;
  onBeforeWaitYield?: (prompt: AskOperatorPrompt) => void;
  onClose?: (options?: StageHandleCloseOptions) => Promise<void>;
  resume?: ConnectedAskWaitResume;
};

/**
 * Connect `AskOperatorWaitChannel` (tool Promise) to a StageHandle wait/deliver
 * loop. Pipeline park stays on StageHitlController via this handle only —
 * runtime never imports the channel.
 */
export function createConnectedAskWaitStageHandle(
  options: ConnectedAskWaitStageHandleOptions,
): StageHandle {
  const { askWaitChannel: channel } = options;
  let closed = false;
  let runLaunched = false;
  let resumeArmed = options.resume !== undefined;
  let resumeResolve: ((answer: OpaqueAnswer) => void) | undefined;
  let resumePromise: Promise<OpaqueAnswer> | undefined;
  let resumeDeliverError: unknown;
  let resumeDeliverStarted = false;

  if (resumeArmed) {
    resumePromise = new Promise<OpaqueAnswer>((resolve) => {
      resumeResolve = resolve;
    });
  }

  const eventQueue: StageHandleEvent[] = [];
  const eventWaiters: Array<(event: StageHandleEvent) => void> = [];

  const enqueue = (event: StageHandleEvent): void => {
    const waiter = eventWaiters.shift();
    if (waiter) {
      waiter(event);
      return;
    }
    eventQueue.push(event);
  };

  const takeEvent = (): Promise<StageHandleEvent> => {
    if (eventQueue.length > 0) {
      return Promise.resolve(eventQueue.shift()!);
    }
    return new Promise<StageHandleEvent>((resolve) => {
      eventWaiters.push(resolve);
    });
  };

  const settleFromRun = (run: () => Promise<StageRunResult>): void => {
    void run()
      .then((result) => {
        if (!closed) {
          enqueue({ status: "completed", result });
        }
      })
      .catch((err) => {
        if (!closed) {
          enqueue({
            status: "completed",
            result: {
              ok: false,
              reason: err instanceof Error ? err.message : String(err),
            },
          });
        }
      });
  };

  channel.setWaitHandler((prompt) => {
    options.onBeforeWaitYield?.(prompt);
    enqueue({ status: "waiting_for_input", request: prompt });
  });

  return {
    stageId: options.stageId,
    async next(): Promise<StageHandleEvent> {
      if (closed) {
        return {
          status: "completed",
          result: { ok: false, reason: "stage handle closed" },
        };
      }

      if (resumeArmed) {
        await resumePromise!;
        resumeArmed = false;
        if (closed) {
          return {
            status: "completed",
            result: { ok: false, reason: "stage handle closed" },
          };
        }
        if (resumeDeliverError !== undefined) {
          return {
            status: "completed",
            result: {
              ok: false,
              reason:
                resumeDeliverError instanceof Error
                  ? resumeDeliverError.message
                  : String(resumeDeliverError),
            },
          };
        }
        settleFromRun(options.resume!.continueRun);
        return takeEvent();
      }

      if (!runLaunched) {
        runLaunched = true;
        settleFromRun(options.run);
      }
      return takeEvent();
    },
    deliverAnswer(answer: OpaqueAnswer) {
      if (resumeArmed && options.resume && !resumeDeliverStarted) {
        resumeDeliverStarted = true;
        try {
          options.resume.onDeliver(answer);
        } catch (err) {
          resumeDeliverError = err;
        }
        const resolve = resumeResolve;
        resumeResolve = undefined;
        resolve?.(answer);
        return;
      }
      channel.deliverAnswer(answer);
    },
    async close(closeOptions?: StageHandleCloseOptions) {
      closed = true;
      if (closeOptions?.park) {
        await options.onClose?.({ park: true });
        return;
      }
      channel.rejectPending("stage handle closed");
      if (resumeResolve) {
        const resolve = resumeResolve;
        resumeResolve = undefined;
        resumeArmed = false;
        resolve(undefined as unknown as OpaqueAnswer);
      }
      while (eventWaiters.length > 0) {
        const waiter = eventWaiters.shift();
        waiter?.({
          status: "completed",
          result: { ok: false, reason: "stage handle closed" },
        });
      }
      await options.onClose?.({ park: false });
    },
  };
}

/**
 * Extract display text from a Pi tool_execution_update partialResult.
 * Prefers content[].text blocks; otherwise JSON-stringifies.
 */
export function extractPartialResultText(partialResult: unknown): string {
  if (partialResult === undefined || partialResult === null) {
    return "";
  }
  if (typeof partialResult === "string") {
    return partialResult;
  }
  if (typeof partialResult === "object") {
    const content = (partialResult as { content?: unknown }).content;
    if (Array.isArray(content)) {
      const parts: string[] = [];
      for (const block of content) {
        if (!block || typeof block !== "object") continue;
        const b = block as { type?: string; text?: string };
        if (b.type === "text" && typeof b.text === "string") {
          parts.push(b.text);
        }
      }
      if (parts.length > 0) {
        return parts.join("");
      }
    }
    try {
      return JSON.stringify(partialResult);
    } catch {
      return String(partialResult);
    }
  }
  return String(partialResult);
}

export type RouteSessionEventToProgressOptions = {
  observer: StageActivityObserver;
  verbose: boolean;
  usage?: StageUsage;
};

type PiAssistantUsage = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
};

/** Merge one assistant message's usage/cost (as reported by pi-ai) into the stage-level accumulator. */
function mergePiAssistantUsage(usage: StageUsage, message: unknown): void {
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

/**
 * Adapter-edge routing: stream deltas to the observer, map milestones to
 * StageActivityEvent. Verbose thinking / live tool partials go to observer
 * hooks (stderr streams + coalesced/throttled persist via onActivity).
 */
export function routeSessionEventToProgress(
  event: Record<string, unknown>,
  options: RouteSessionEventToProgressOptions,
): void {
  const { observer, verbose, usage } = options;

  if (event.type === "message_update") {
    const ame = event.assistantMessageEvent;
    if (ame && typeof ame === "object") {
      const update = ame as { type?: string; delta?: string };
      if (update.type === "text_delta") {
        observer.onAssistantTextDelta(update.delta ?? "");
        return;
      }
      if (verbose && update.type === "thinking_delta") {
        observer.onThinkingDelta(update.delta ?? "");
        return;
      }
    }
    return;
  }

  if (
    verbose &&
    event.type === "tool_execution_update"
  ) {
    const text = extractPartialResultText(event.partialResult);
    if (text) {
      observer.onToolPartialResult(text);
    }
    return;
  }

  if (event.type === "message_end" || event.type === "agent_end") {
    observer.onStreamBoundary();
    if (usage && event.type === "message_end") {
      mergePiAssistantUsage(usage, event.message);
    }
  }

  if (
    event.type === "agent_start" ||
    event.type === "turn_start" ||
    event.type === "tool_execution_start"
  ) {
    observer.onStreamBoundary();
  }

  const activity = mapSessionEventToActivity(event);
  if (!activity) {
    return;
  }
  observer.onActivity(activity);
}

/**
 * Map Pi session events to StageActivityEvent at the adapter edge, then
 * forward to the activity observer (stderr + onActivity).
 */
function attachStageProgress(
  session: AgentSession,
  onActivity?: (event: StageActivityEvent) => void,
  usage?: StageUsage,
  onAssistantTextDelta?: (delta: string) => void,
): () => void {
  const observer = createStageActivityObserver({
    onActivity,
    onAssistantTextDelta,
    writeStderr: true,
  });
  const verbose = readActivityVerbose();
  let lastContextPercent = -1;

  const unsubscribe = session.subscribe((event) => {
    const raw = event as unknown as Record<string, unknown>;
    routeSessionEventToProgress(raw, { observer, verbose, usage });
    if (raw.type === "compaction_end") {
      lastContextPercent = -1;
      const end = raw as unknown as CompactionEndSessionEvent;
      if (usage) addCompactionUsage(usage, session.model?.id, end);
      observer.onActivity(compactionActivityEvent(end, session.getContextUsage()?.tokens ?? null));
      const after = end.result?.estimatedTokensAfter;
      const window = session.getContextUsage()?.contextWindow ?? 0;
      if (session.getContextUsage()?.tokens == null && typeof after === "number" && Number.isFinite(after) && window > 0) {
        lastContextPercent = Math.min(100, Math.round((after / window) * 100));
        observer.onActivity({ event: "context_usage", tokens: after, contextWindow: window, percent: lastContextPercent });
      }
    }
    if (raw.type !== "message_end" && raw.type !== "compaction_end") return;
    const context = session.getContextUsage();
    if (context?.tokens == null || context.contextWindow <= 0) return;
    const percent = Math.min(100, Math.round((context.tokens / context.contextWindow) * 100));
    if (percent === lastContextPercent) return;
    lastContextPercent = percent;
    observer.onActivity({
      event: "context_usage",
      tokens: context.tokens,
      contextWindow: context.contextWindow,
      percent,
    });
  });

  return () => {
    unsubscribe();
    observer.dispose();
  };
}

function formatGrantedArtifacts(
  grants: StageRunInput["roots"]["artifactGrants"],
): string {
  if (grants === undefined || grants.length === 0) {
    return "No prior artifacts are granted in this sandbox. Do not open stages/<id>/attempts/... host layouts.";
  }
  const lines = [
    "Prior artifacts are read-only. Read the sandbox path on each line. A file grant is a file at that path. A directory grant is a directory. Do not open stages/<id>/attempts/... host layouts.",
  ];
  for (const grant of grants) {
    const name = grant.listedPath.split("/").pop() || grant.listedPath;
    lines.push(`- ${name} (${grant.kind}) → ${grant.containerPath}`);
    lines.push(`  from ${grant.listedPath}`);
  }
  return lines.join("\n");
}

function buildUserPrompt(
  input: StageRunInput,
  emitToolName: string,
  emitHintOverride?: string,
  artifactToolName?: string,
): string {
  let emitHint =
    emitHintOverride ??
    `Required final action: call ${emitToolName} exactly once with status, summary, and artifacts (run-relative paths).`;

  if (input.stage.payload_schema !== undefined) {
    emitHint += `\nOn status=success, payload is required and must match this JSON Schema:\n${JSON.stringify(input.stage.payload_schema, null, 2)}`;
  }

  const checklistChecks = input.completionContract?.checks.filter(
    (check) => check.type === "checklist",
  ) ?? [];
  if (checklistChecks.length > 0) {
    emitHint += `\nBefore emitting success, self-review every required checklist item. Include checklist_attestations in the envelope with each check_id and its complete item list exactly as declared:\n${JSON.stringify(checklistChecks, null, 2)}`;
  }

  if (input.repairContext !== undefined) {
    emitHint += `\nThis is recovery attempt ${input.roots.attempt ?? input.repairContext.prior_attempt + 1}. The previous candidate did not pass Stageflow verification. Address the failed checks before emitting success.`;
    if (input.repairContext.operator_guidance) {
      emitHint += `\nThe operator approved this retry with these instructions:\n${input.repairContext.operator_guidance}`;
    }
    if (input.repairContext.failed_checks?.length) {
      emitHint += `\nFailed-check evidence from attempt ${input.repairContext.prior_attempt}:\n${JSON.stringify(input.repairContext.failed_checks, null, 2)}`;
    }
  }

  if (input.feedbackLoopEmitContext !== undefined) {
    emitHint += `\nFeedback-loop decision: this stage is a feedback-loop source. On status=success, feedback_loop is required. Emit either {"action":"continue"} to proceed downstream or {"action":"send_back","target":"…"} to request another pass.`;
    emitHint += `\nAllowed send_back target: ${input.feedbackLoopEmitContext.target}.`;
    emitHint += `\nA send_back decision cannot be combined with fork_choice.`;
  }

  const attempt = input.roots.attempt ?? 1;
  const attemptArtifactsPath = `stages/${runtimeStageId(input)}/attempts/${attempt}/artifacts/`;
  const sandboxed = input.roots.containerName !== undefined;
  const changeApproach = input.stage.independence === "open";
  const skillBaseDirs = [
    input.stage.skill !== undefined && input.skillFilePath !== undefined
      ? path.dirname(input.skillFilePath)
      : undefined,
    input.browserSkillFilePath !== undefined
      ? path.dirname(input.browserSkillFilePath)
      : undefined,
  ].filter((dir): dir is string => dir !== undefined);
  const skillBaseDir = skillBaseDirs.length > 0 ? skillBaseDirs.join(", ") : undefined;
  const browserGuidance = formatBrowserGuidance(input);
  const toolOutputGuidance =
    Object.keys(input.resolvedMcpServers ?? {}).length > 0 ||
    (input.stage.email?.length ?? 0) > 0
      ? `Large tool results are saved automatically as stage artifacts under ${attemptArtifactsPath}${TOOL_OUTPUT_ARTIFACT_DIR}/. The tool result names the path. Read or grep that file; do not copy tool output into ${artifactToolName ?? "an artifact"}.`
      : "";
  const artifactGuidance = sandboxed
    ? [
        "Sandbox desk: /workspace. read, write, and edit run only inside that desk. grep, find, and ls search that desk.",
        input.roots.readonlyDir
          ? `One folder is mounted read-only at ${input.roots.readonlyDir}. Read the files there. grep, find, and ls can search that folder. ${
              changeApproach
                ? OPEN_CHANGE_APPROACH_INSTRUCTION
                : "If a file you were given is not in that folder, stop and say so. Do not create stand-in documents."
            }`
          : "The host filesystem is not mounted.",
        input.roots.checkoutRoot
          ? `Checkout: /workspace/checkout. The host checkout path is not mounted.`
          : "This stage has no checkout. Scratch files go in /workspace/work.",
        "Scratch space is /workspace/work. Desk /workspace/artifacts is not durable — bash or builtin writes there do not persist for emit or the next stage.",
        artifactToolName !== undefined
          ? `Durable stage artifacts only via ${artifactToolName} (path relative to ${attemptArtifactsPath}). Use the returned run-relative path in ${emitToolName}.`
          : `Durable stage artifacts belong under ${attemptArtifactsPath} relative to the run folder.`,
        formatGrantedArtifacts(input.roots.artifactGrants),
      ].join("\n")
    : input.roots.mode === "bound" && artifactToolName !== undefined
      ? [
          `Project checkout (agent cwd): ${input.roots.checkoutRoot}`,
          `Factory run workspace: ${input.roots.runWorkspaceDir}`,
          `Builtin tools (read, bash, write, edit, grep, find, and ls) are for work inside the project checkout.`,
          skillBaseDir !== undefined
            ? `Absolute read and bash against ${skillBaseDir} are in bounds for the linked skill.`
            : undefined,
          `Create factory stage artifacts only with ${artifactToolName} (path relative to ${attemptArtifactsPath}). Use the returned run-relative path in ${emitToolName}.`,
          `This is soft guidance: prefer ${artifactToolName} for factory files under the run workspace; do not rely on relative builtin writes for those files.`,
        ]
          .filter(Boolean)
          .join("\n")
      : artifactToolName !== undefined
        ? [
            `Create factory stage artifacts with ${artifactToolName} (path relative to ${attemptArtifactsPath}). Use the returned run-relative path in ${emitToolName}.`,
            `This is soft guidance: prefer ${artifactToolName} for factory files under the run workspace; do not rely on relative builtin writes for those files.`,
          ].join("\n")
        : `Create factory stage artifacts under ${attemptArtifactsPath} relative to the run folder.`;

  return [
    ...(input.stage.channels?.length ? [
      `Stageflow channels: ${JSON.stringify(input.stage.channels.map(channel => ({ channel: channel.alias ?? channel.connection, operations: channel.operations })))}. Use send_message with the channel name. Recipients are fixed by configuration and you cannot change them. Use a stable operationKey for each intended message. Provider acceptance does not prove delivery. Never resend an unknown submission automatically.`,
    ] : []),
    ...(input.memoryPrompt !== undefined
      ? [input.memoryPrompt]
      : input.memory
        ? [memorySession(input.memory).prompt]
        : []),
    ...(input.stage.email?.length ? [
      `Stageflow email permissions: ${JSON.stringify(input.stage.email)}. Use only declared accounts and operations. Use a stable operationKey for each intended message. Provider acceptance does not prove delivery. Never resend an unknown submission automatically.`,
    ] : []),
    `Task id: ${input.task.id}`,
    `Stage id: ${runtimeStageId(input)}`,
    `Goal: ${input.task.goal}`,
    input.task.context ? `Context: ${input.task.context}` : "",
    input.task.constraints ? `Constraints: ${input.task.constraints}` : "",
    input.task.input !== undefined
      ? `Input: ${JSON.stringify(input.task.input, null, 2)}`
      : "",
    formatPriorEnvelope(
      input.priorEnvelope,
      input.priorEnvelopes,
      input.priorEnvelopesByStage,
    ),
    input.feedbackLoopContext !== undefined
      ? formatFeedbackLoopContext(input.feedbackLoopContext, input.sessionMode)
      : "",
    "",
    artifactGuidance,
    changeApproach && input.roots.readonlyDir === undefined
      ? OPEN_CHANGE_APPROACH_INSTRUCTION
      : "",
    toolOutputGuidance,
    browserGuidance,
    emitHint,
  ]
    .filter(Boolean)
    .join("\n");
}

function formatBrowserGuidance(input: StageRunInput): string {
  const browser = input.stage.browser;
  if (browser === undefined) return "";
  const lines = [
    "This stage has a browser. Run only agent-browser commands in bash. The session is already set in the environment.",
  ];
  if (browser.allow_domains !== undefined && browser.allow_domains.length > 0) {
    lines.push(
      `Allowed domains: ${browser.allow_domains.join(", ")}. Open no other domain.`,
    );
  }
  if (
    input.browserSkillFilePath !== undefined &&
    input.stage.skill !== BROWSER_SKILL_NAME
  ) {
    lines.push(
      input.stage.skill !== undefined
        ? `Before you use the browser, read the browser skill at ${input.browserSkillFilePath}.`
        : "Follow the browser skill.",
    );
  }
  return lines.join("\n");
}

export function composeStageUserPrompt(
  input: StageRunInput,
  emitToolName: string,
  emitHintOverride?: string,
  artifactToolName?: string,
): string {
  const body = buildUserPrompt(
    input,
    emitToolName,
    emitHintOverride,
    artifactToolName,
  );
  if (input.stage.skill !== undefined) {
    return `/skill:${input.stage.skill} ${body}`;
  }
  if (input.browserSkillFilePath !== undefined && input.stage.browser !== undefined) {
    return `/skill:${BROWSER_SKILL_NAME} ${body}`;
  }
  return body;
}

/**
 * Pi stages carry the whole assignment (task, prior envelopes, envelope
 * contract, guidance) in the system prompt: compaction never summarizes it.
 */
export function composeStagePiSystemPrompt(
  input: StageRunInput,
  emitToolName: string,
  emitHintOverride?: string,
  artifactToolName?: string,
  checkoutContext?: string,
): string {
  const parts = [
    input.stage.system_prompt,
    ...(checkoutContext !== undefined && checkoutContext !== "" ? ["", checkoutContext] : []),
    "",
    "# Working state",
    WORKING_STATE_GUIDANCE,
    "",
    "# Stage assignment",
    buildUserPrompt(input, emitToolName, emitHintOverride, artifactToolName),
  ];
  if (input.stage.artifacts?.publish === true) {
    parts.push(
      "",
      genUiPublishPrompt({
        publisher: "stage",
        ...(input.stage.artifacts.expect ? { expect: input.stage.artifacts.expect } : {}),
        functions: bindableFunctionsFromAttachments(functionCatalogRoot(input), input.stage.tools?.functions ?? []),
      }),
    );
  }
  return parts.join("\n");
}

export function composeStagePiKickoffPrompt(input: StageRunInput): string {
  const body =
    "Begin this stage. Your task, inputs, constraints and the required final action are in your system prompt under \"Stage assignment\".";
  if (input.stage.skill !== undefined) return `/skill:${input.stage.skill} ${body}`;
  if (input.browserSkillFilePath !== undefined && input.stage.browser !== undefined) {
    return `/skill:${BROWSER_SKILL_NAME} ${body}`;
  }
  return body;
}

export function composeFeedbackResumePrompt(input: StageRunInput): string {
  if (input.feedbackLoopContext === undefined) {
    throw new Error("feedback_resume requires feedbackLoopContext");
  }
  return [
    "Continue this stage after feedback-loop send-back.",
    "Incorporate the operator/source feedback below, then complete the stage (emit an envelope when done).",
    formatFeedbackLoopContext(
      input.feedbackLoopContext,
      input.sessionMode ?? "feedback_resume",
    ),
  ].join("\n\n");
}

function mcpExtensionTools(loader: DefaultResourceLoader): string[] {
  const inlinePath = `<inline:${STAGEFLOW_PI_MCP_EXTENSION_NAME}>`;
  return loader
    .getExtensions()
    .extensions.filter((ext) => ext.path === inlinePath)
    .flatMap((ext) => [...ext.tools.keys()]);
}

export function mcpToolMetadataMissing(loader: DefaultResourceLoader): boolean {
  return mcpExtensionTools(loader).includes("mcp");
}

export function collectMcpExtensionToolNames(
  loader: DefaultResourceLoader,
): { ok: true; names: string[] } | { ok: false; unrequested: string[] } {
  const names: string[] = [];
  const unrequested: string[] = [];
  for (const name of mcpExtensionTools(loader)) {
    if (UNREQUESTED_MCP_ADAPTER_TOOLS.has(name)) unrequested.push(name);
    else names.push(name);
  }
  return unrequested.length > 0 ? { ok: false, unrequested } : { ok: true, names };
}

async function shutdownSession(session: AgentSession | undefined): Promise<void> {
  if (!session) {
    return;
  }
  // Bound abort: waitForIdle can hang if a provider bridge is mid-flight.
  try {
    await Promise.race([
      session.abort(),
      new Promise<void>((resolve) => setTimeout(resolve, 3_000)),
    ]);
  } catch {
    // ignore abort errors during teardown
  }
  try {
    session.dispose();
  } catch {
    // ignore dispose errors during teardown
  }
}

function resultFromCapture(capture: EmitCapture, providerError?: string): StageRunResult {
  if (providerError !== undefined && !capture.envelope) {
    return { ok: false, reason: `provider error: ${providerError}` };
  }
  if (capture.error && !capture.envelope) {
    return { ok: false, reason: capture.error };
  }
  if (!capture.envelope) {
    return { ok: false, reason: "missing emit_stage_envelope" };
  }
  if (!isAdvancingEnvelope(capture.envelope)) {
    return {
      ok: false,
      reason: "status: failure",
      envelope: capture.envelope,
    };
  }
  return { ok: true, envelope: capture.envelope };
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

/** Stable Pi session JSONL path under the run workspace stage dir. */
export function stageSessionFilePath(
  roots: Pick<StageRoots, "runWorkspaceDir" | "attempt">,
  stageId: string,
): string {
  const ctx =
    roots.attempt !== undefined
      ? attemptContext(roots.attempt)
      : noAttemptContext();
  return ctx.sessionPath(roots.runWorkspaceDir, stageId);
}

export function resolveStageSessionFile(input: StageRunInput): string {
  return (
    input.resumeToken ??
    stageSessionFilePath(input.roots, runtimeStageId(input))
  );
}

export class StageSessionReconstructError extends Error {
  readonly stageId: string;
  readonly sessionFile: string;

  constructor(
    message: string,
    options: { stageId: string; sessionFile: string; cause?: unknown },
  ) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "StageSessionReconstructError";
    this.stageId = options.stageId;
    this.sessionFile = options.sessionFile;
  }
}

/**
 * Create or reopen the durable stage session file under the run workspace.
 * Touches an empty file first so Pi flushes the session header immediately.
 */
export async function createStageSessionManager(
  roots: StageRoots,
  stageId: string,
  sessionFile = stageSessionFilePath(roots, stageId),
): Promise<SessionManager> {
  await mkdir(path.dirname(sessionFile), { recursive: true });
  if (!(await fileExists(sessionFile))) {
    await writeFile(sessionFile, "");
  }
  return SessionManager.open(sessionFile, path.dirname(sessionFile), roots.cwd);
}

/**
 * Open an existing stage session for post-restart reconstruct.
 * Missing or corrupt files fail closed (KTD7) — never create a fresh session.
 */
export async function openStageSessionManager(
  roots: StageRoots,
  stageId: string,
): Promise<SessionManager> {
  const sessionFile = stageSessionFilePath(roots, stageId);
  if (!(await fileExists(sessionFile))) {
    throw new StageSessionReconstructError(
      `stage session file missing for resume: ${sessionFile}`,
      { stageId, sessionFile },
    );
  }
  try {
    return SessionManager.open(sessionFile, path.dirname(sessionFile), roots.cwd);
  } catch (err) {
    throw new StageSessionReconstructError(
      `stage session file corrupt or unreadable for resume: ${sessionFile}`,
      { stageId, sessionFile, cause: err },
    );
  }
}

/**
 * Ensure the session is on disk before signaling waiting_for_input (KTD4).
 * Dispose of the live AgentSession must not delete this file.
 */
export function ensureStageSessionFlushed(
  sessionManager: SessionManager,
  stageId: string,
): string {
  const sessionFile = sessionManager.getSessionFile();
  if (!sessionManager.isPersisted() || !sessionFile) {
    throw new StageSessionReconstructError(
      "stage session is not persisted; cannot wait for input",
      { stageId, sessionFile: sessionFile ?? "(none)" },
    );
  }
  return sessionFile;
}

const PREMATURE_ASK_OPERATOR_CLOSE = "stage handle closed";

/**
 * Remove an erroneous ask_operator toolResult written when a parked worker
 * tears down before the operator answers. Restores an open tool call on disk.
 */
export async function repairPrematureAskOperatorClosure(
  sessionFile: string,
): Promise<boolean> {
  let text: string;
  try {
    text = await readFile(sessionFile, "utf8");
  } catch {
    return false;
  }
  const lines = text.split("\n").filter((line) => line.trim().length > 0);
  if (lines.length === 0) {
    return false;
  }

  const entries: unknown[] = [];
  for (const line of lines) {
    try {
      entries.push(JSON.parse(line));
    } catch {
      return false;
    }
  }

  let changed = false;
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (!entry || typeof entry !== "object") continue;
    if ((entry as { type?: string }).type !== "message") continue;
    const message = (entry as { message?: Record<string, unknown> }).message;
    if (!message || message.role !== "toolResult") continue;
    if (message.toolName !== ASK_OPERATOR_TOOL_NAME || message.isError !== true) continue;
    const content = message.content;
    if (!Array.isArray(content)) continue;
    const first = content[0] as { text?: string } | undefined;
    if (first?.text !== PREMATURE_ASK_OPERATOR_CLOSE) continue;

    entries.splice(i, 1);
    changed = true;
    while (i < entries.length) {
      const next = entries[i];
      if (!next || typeof next !== "object") break;
      if ((next as { type?: string }).type !== "message") break;
      const nextMessage = (next as { message?: Record<string, unknown> }).message;
      if (nextMessage?.role !== "assistant") break;
      if (
        nextMessage.stopReason === "error" ||
        typeof nextMessage.errorMessage === "string"
      ) {
        entries.splice(i, 1);
        continue;
      }
      break;
    }
    break;
  }

  if (!changed) {
    return false;
  }

  await writeFile(
    sessionFile,
    `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`,
  );
  return true;
}

function opaqueAnswerToText(answer: OpaqueAnswer): string {
  if (typeof answer === "string") return answer;
  try {
    return JSON.stringify(answer);
  } catch {
    return String(answer);
  }
}

type OpenToolCall = { toolCallId: string; toolName: string };

function findOpenToolCall(sessionManager: SessionManager): OpenToolCall | undefined {
  const entries = sessionManager.buildContextEntries();
  const answered = new Set<string>();
  for (const entry of entries) {
    if (entry.type !== "message") continue;
    const message = entry.message as {
      role?: string;
      toolCallId?: string;
    };
    if (message.role === "toolResult" && typeof message.toolCallId === "string") {
      answered.add(message.toolCallId);
    }
  }

  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry.type !== "message") continue;
    const message = entry.message as {
      role?: string;
      content?: unknown;
    };
    if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (
        block &&
        typeof block === "object" &&
        (block as { type?: string }).type === "toolCall"
      ) {
        const toolCall = block as {
          id?: string;
          name?: string;
        };
        if (
          typeof toolCall.id === "string" &&
          typeof toolCall.name === "string" &&
          !answered.has(toolCall.id)
        ) {
          return { toolCallId: toolCall.id, toolName: toolCall.name };
        }
      }
    }
  }
  return undefined;
}

export type InjectOpaqueAnswerResult = {
  injectedAs: "tool_result" | "custom_message";
  toolCallId?: string;
  toolName?: string;
};

/**
 * Inject an opaque operator answer into the persisted conversation (R9).
 * Prefers completing an open tool call as a tool result (T2 seam); otherwise
 * appends a custom message that stays in LLM context.
 */
export function injectOpaqueAnswerIntoSession(
  sessionManager: SessionManager,
  answer: OpaqueAnswer,
): InjectOpaqueAnswerResult {
  const text = opaqueAnswerToText(answer);
  const open = findOpenToolCall(sessionManager);
  if (open) {
    sessionManager.appendMessage({
      role: "toolResult",
      toolCallId: open.toolCallId,
      toolName: open.toolName,
      content: [{ type: "text", text }],
      isError: false,
      timestamp: Date.now(),
    });
    return {
      injectedAs: "tool_result",
      toolCallId: open.toolCallId,
      toolName: open.toolName,
    };
  }

  sessionManager.appendCustomMessageEntry(
    "stageflow.operator_answer",
    text,
    true,
    { answer },
  );
  return { injectedAs: "custom_message" };
}

export type ReconstructedStageSession = {
  session: AgentSession;
  sessionManager: SessionManager;
  sessionFile: string;
  injection: InjectOpaqueAnswerResult;
  restore: () => void;
  shutdown: () => Promise<void>;
};

type StageSessionWiring = {
  sessionManager: SessionManager;
  modelRuntime: ModelRuntime;
  settingsManager: SettingsManager;
  loader: DefaultResourceLoader;
  tools: string[];
  customTools: ReturnType<typeof defineTool>[];
  emitDefName: string;
  askOperatorDefName?: string;
  artifactDefName?: string;
  restoreProvider?: () => void;
  capture: EmitCapture;
  usage: StageUsage;
  askWaitChannel: AskOperatorWaitChannel;
  connecting?: Promise<void>;
  cancelConnecting?: () => void;
};

async function prepareStageSessionWiring(
  input: StageRunInput,
  sessionManager: SessionManager,
  modelAccess: ModelAccess,
  existingAskWaitChannel?: AskOperatorWaitChannel,
): Promise<StageSessionWiring | StageRunResult> {
  const { roots } = input;
  if (stageMcpAllowlistRestricts(input.stage) && isCursorModelRef(input.stage.model ?? "")) {
    return { ok: false, reason: STAGE_MCP_NATIVE_TOOLS_REASON };
  }
  const functionAttachments = input.stage.tools?.functions ?? [];
  if (functionAttachments.length > 0 && isCursorModelRef(input.stage.model ?? "")) {
    const projectRoot = functionCatalogRoot(input);
    const resolved = await resolveFunctionTools({ projectRoot, attachments: functionAttachments });
    const name = resolved.ok ? (resolved.tools[0]?.name ?? functionAttachments[0]!.id) : functionAttachments[0]!.id;
    return { ok: false, reason: cursorFunctionToolReason(name) };
  }
  const provider = findProviderSupport(input.stage.model);
  if (process.env[SF_STAGE_WORKER] === "1" && !provider) {
    if (!roots.authPath || !isUsableAuthFile(roots.authPath)) {
      const authPath = roots.authPath;
      return {
        ok: false,
        reason: authPath
          ? "Stage provider auth is not configured (agent/auth.json in the credential home, STAGEFLOW_CREDENTIAL_HOME, is missing or empty). Configure credentials via `sf providers` or the operator console Providers page."
          : `Stage provider auth is not configured (${STAGEFLOW_AGENT_AUTH_PATH_ENV} is unset).`,
      };
    }
  }
  if (
    process.env[SF_STAGE_WORKER] === "1" &&
    provider &&
    isCursorModelRef(input.stage.model) &&
    !readCursorApiKey()
  ) {
    return {
      ok: false,
      reason:
        "Stage provider auth is not configured (Cursor API key missing from the credential root).",
    };
  }
  const capture: EmitCapture = {};
  const usage: StageUsage = emptyStageUsage();
  const askWaitChannel = existingAskWaitChannel ?? new AskOperatorWaitChannel();

  const emitDef = createEmitStageEnvelopeTool(
    capture,
    input.stage.payload_schema,
    input.forkEmitContext,
    input.cloneEmitContext,
    {
      checks: input.stage.pre_emit_checks,
      readQaTrail: input.readQaTrail,
      artifactPresence: {
        runWorkspaceDir: roots.runWorkspaceDir,
        stageId: runtimeStageId(input),
        attempt: roots.attempt ?? 1,
      },
      ...(input.stage.artifacts?.expect !== undefined
        ? {
            expectedArtifactIds: input.stage.artifacts.expect,
            readPublishedArtifactIds: input.publishedArtifactIds,
          }
        : {}),
    },
    input.feedbackLoopEmitContext,
  );
  const emitTool = defineTool({
    ...emitDef,
    constrainedSampling: { type: "json_schema", strict: "prefer" },
  });

  const gateKinds = input.stage.gate_kinds;
  const includeAsk = Array.isArray(gateKinds) && gateKinds.length > 0;
  const askDef = includeAsk
    ? createAskOperatorTool({
        requestWait: (prompt) => askWaitChannel.requestWait(prompt),
        allowedKinds: gateKinds,
      })
    : undefined;
  const askTool = askDef
    ? defineTool({
        ...askDef,
        constrainedSampling: { type: "json_schema", strict: "prefer" },
      })
    : undefined;

  const artifactDef = createWriteStageArtifactTool({
    runWorkspaceDir: roots.runWorkspaceDir,
    stageId: runtimeStageId(input),
    attempt: roots.attempt ?? 1,
  });
  const artifactTool = defineTool({
    ...artifactDef,
    constrainedSampling: { type: "json_schema", strict: "prefer" },
  });

  const publishOptIn = input.stage.artifacts?.publish === true && input.publishArtifact !== undefined;
  const publishDef = publishOptIn
    ? createPublishArtifactTool({
        runWorkspaceDir: roots.runWorkspaceDir,
        stageId: runtimeStageId(input),
        attempt: roots.attempt ?? 1,
        publish: input.publishArtifact!,
      })
    : undefined;
  const publishTool = publishDef
    ? defineTool({
        ...publishDef,
        constrainedSampling: { type: "json_schema", strict: "prefer" },
      })
    : undefined;

  if (input.stage.skill !== undefined && input.skillFilePath === undefined) {
    return {
      ok: false,
      reason: `Skill "${input.stage.skill}" is not installed`,
    };
  }

  const additionalSkillPaths = [
    input.skillFilePath,
    input.stage.browser !== undefined ? input.browserSkillFilePath : undefined,
  ].filter((p, i, all): p is string => p !== undefined && all.indexOf(p) === i);

  const additionalExtensionPaths: string[] = [];
  let restoreProvider: (() => void) | undefined;
  if (provider) {
    const prepared = provider.prepare(input.stage.model);
    if (prepared.error) {
      return { ok: false, reason: prepared.error };
    }
    additionalExtensionPaths.push(...prepared.extensionPaths);
    restoreProvider = prepared.restore;
  }

  let attached: Awaited<ReturnType<typeof attachIsolatedMcp>> | undefined;
  try {
    const modelRuntime = await modelAccess.openModelRuntime({
      owner: input.owner ?? LOCAL_OWNER,
      purpose: "stage",
      ...(roots.authPath ? { binding: { authPath: roots.authPath } } : {}),
    });
    if (modelRuntime === undefined) return { ok: false, reason: "Model access is unavailable." };
    const settingsManager = createPiSettingsManager();
    const hostLogin = readFrozenHostLoginServers(
      hostLoginAttemptKey({
        runId: input.runId,
        stageId: runtimeStageId(input),
        attempt: roots.attempt,
      }),
    );
    const workerMcpServers = omitFrozenHostLogin(input.resolvedMcpServers, hostLogin);
    const mcpSnapshot =
      Object.keys(workerMcpServers).length > 0 ? workerMcpServers : undefined;
    attached = await attachIsolatedMcp(mcpSnapshot, {
      lifecycle: "eager",
    });
    const failAfterAttach = (reason: string): StageRunResult => {
      attached?.cancel?.();
      restoreProvider?.();
      return { ok: false, reason };
    };
    const contextWiring = createSessionContextWiring({
      workingState: true,
      independence: stageIndependencePolicy(input.stage.independence).level,
    });
    const extensionFactories: InlineExtension[] = [
      {
        name: STAGEFLOW_PATH_DENY_EXTENSION_NAME,
        factory: createDurableRootPathDenyExtension({
          runWorkspaceDir: roots.runWorkspaceDir,
          durableRoot: globalStageflowHome(),
          ...(roots.checkoutRoot !== undefined
            ? { checkoutRoot: roots.checkoutRoot }
            : {}),
        }),
      },
      ...(input.stage.memories?.length
        ? [{
            name: "stageflow-memory-bash-deny",
            factory: createMemoryStoreBashDenyExtension({ home: globalStageflowHome() }),
          }]
        : []),
      {
        name: STAGEFLOW_TOOL_OUTPUT_EXTENSION_NAME,
        factory: createToolOutputBudgetExtension({
          runWorkspaceDir: roots.runWorkspaceDir,
          stageId: runtimeStageId(input),
          attempt: roots.attempt ?? 1,
          turnCapped: new Set(["read", "bash", "grep", "find", "ls"]),
          exempt: new Set([
            "read",
            "bash",
            "grep",
            "find",
            "ls",
            ...contextWiring.budgetExemptNames,
            emitDef.name,
            artifactDef.name,
            askDef?.name ?? ASK_OPERATOR_TOOL_NAME,
            ...(publishDef !== undefined ? [publishDef.name] : []),
          ]),
        }),
      },
      ...contextWiring.extensions,
      ...(attached.extensionFactories ?? []),
    ];
    const checkoutContext = await readCheckoutAgentsContext(input);
    const loader = createSealedResourceLoader({
      cwd: roots.cwd,
      agentDir: roots.agentDir,
      settingsManager,
      systemPrompt: composeStagePiSystemPrompt(
        input,
        emitDef.name,
        provider?.emitToolHint?.(emitDef.name),
        artifactDef.name,
        checkoutContext,
      ),
      additionalExtensionPaths,
      ...(additionalSkillPaths.length > 0 ? { additionalSkillPaths } : {}),
      extensionFactories,
      ...(attached.eventBus !== undefined ? { eventBus: attached.eventBus } : {}),
    });
    await loader.reload();
    if (
      attached.extensionFactories !== undefined &&
      mcpSnapshot !== undefined &&
      mcpToolMetadataMissing(loader)
    ) {
      // A cold adapter metadata cache registers only the `mcp` gateway at load,
      // and the session allowlist is fixed at load. Warm the cache, then reload
      // so the declared servers' direct tools exist when the allowlist is built.
      try {
        await warmIsolatedMcpMetadata(mcpSnapshot, { cwd: roots.cwd });
      } catch (err) {
        return failAfterAttach(err instanceof Error ? err.message : String(err));
      }
      await loader.reload();
      if (mcpToolMetadataMissing(loader)) {
        return failAfterAttach(
          `MCP tool metadata unavailable for: ${Object.keys(mcpSnapshot).join(", ")}`,
        );
      }
    }

    const extensionErrors = loader.getExtensions().errors;
    if (extensionErrors.length > 0) {
      return failAfterAttach(
        `Failed to load Pi extension(s): ${extensionErrors
          .map((e) => `${e.path}: ${e.error}`)
          .join("; ")}`,
      );
    }

    const skillDiagnostics = loader
      .getSkills()
      .diagnostics.filter((d) => d.type === "error" || d.type === "collision");
    if (skillDiagnostics.length > 0) {
      return failAfterAttach(
        `Failed to load skill(s): ${skillDiagnostics
          .map((d) => (d.path !== undefined ? `${d.path}: ${d.message}` : d.message))
          .join("; ")}`,
      );
    }
    if (
      input.stage.skill !== undefined &&
      !loader.getSkills().skills.some((skill) => skill.name === input.stage.skill)
    ) {
      return failAfterAttach(`Skill "${input.stage.skill}" is not installed`);
    }

    const customTools: StageSessionWiring["customTools"] = askTool
      ? [emitTool, askTool, artifactTool]
      : [emitTool, artifactTool];
    if (publishTool) customTools.push(publishTool);
    const tools = resolveStageToolNames(
      emitDef.name,
      artifactDef.name,
      askDef?.name ?? ASK_OPERATOR_TOOL_NAME,
      gateKinds,
      publishTool !== undefined,
    );
    tools.push(...contextWiring.toolNames);
    if (attached.extensionFactories !== undefined) {
      const mcpTools = collectMcpExtensionToolNames(loader);
      if (!mcpTools.ok) {
        return failAfterAttach(
          `MCP adapter registered unrequested tool(s): ${mcpTools.unrequested.join(", ")}`,
        );
      }
      tools.push(...filterStageWorkerMcpToolNames(
        input.stage,
        Object.keys(mcpSnapshot ?? {}),
        mcpTools.names,
      ));
    }
    if (input.channels && input.stage.channels?.some(channel => channel.operations.includes("send"))) {
      const definition = createSendMessageTool(input.channels);
      customTools.push(defineTool({
        ...definition,
        constrainedSampling: { type: "json_schema", strict: "prefer" },
      }));
      tools.push(definition.name);
    }
    if (input.memory) {
      for (const definition of memorySession(input.memory).tools) {
        customTools.push(defineTool({
          ...definition,
          constrainedSampling: { type: "json_schema", strict: "prefer" },
        }));
        tools.push(definition.name);
      }
    }
    if (input.email) {
      const permitted = new Set(input.stage.email?.flatMap(permission => permission.operations));
      const definitions = [
        permitted.has("send") ? createSendEmailTool(input.email) : undefined,
        permitted.has("reply") ? createReplyEmailTool(input.email) : undefined,
        permitted.has("search") ? createSearchEmailTool(input.email) : undefined,
        permitted.has("getMessage") ? createGetEmailTool(input.email) : undefined,
        permitted.has("downloadAttachment") ? createDownloadEmailAttachmentTool(input.email) : undefined,
      ];
      for (const definition of definitions) if (definition) {
        customTools.push(defineTool({
          ...definition,
          constrainedSampling: { type: "json_schema", strict: "prefer" },
        }));
        tools.push(definition.name);
      }
    }
    if (roots.containerName !== undefined) {
      const browserEnv = sandboxBrowserEnv({ ...process.env, ...input.browserEnv });
      const sandboxTools = {
        containerName: roots.containerName,
        ...(browserEnv !== undefined ? { shellEnv: browserEnv } : {}),
        ...(roots.containerDockerBin !== undefined
          ? { dockerBin: roots.containerDockerBin }
          : {}),
        ...(roots.readonlyDir !== undefined ? { readonlyDir: roots.readonlyDir } : {}),
        ...(input.stage.independence === "open"
          ? { missingFileGuidance: OPEN_CHANGE_APPROACH_INSTRUCTION }
          : {}),
      };
      const sampling = { type: "json_schema", strict: "prefer" } as const;
      customTools.push(
        defineTool({ ...createSandboxReadTool(sandboxTools), constrainedSampling: sampling }),
        defineTool({ ...createSandboxWriteTool(sandboxTools), constrainedSampling: sampling }),
        defineTool({ ...createSandboxEditTool(sandboxTools), constrainedSampling: sampling }),
        defineTool({ ...createSandboxBashTool(sandboxTools), constrainedSampling: sampling }),
        defineTool({ ...createSandboxGrepTool(sandboxTools), constrainedSampling: sampling }),
        defineTool({ ...createSandboxFindTool(sandboxTools), constrainedSampling: sampling }),
        defineTool({ ...createSandboxLsTool(sandboxTools), constrainedSampling: sampling }),
      );
    } else {
      const sampling = { type: "json_schema", strict: "prefer" } as const;
      customTools.push(
        defineTool({ ...createWorkingTreeGrepTool(roots.cwd), constrainedSampling: sampling }),
        defineTool({ ...createWorkingTreeFindTool(roots.cwd), constrainedSampling: sampling }),
        defineTool({ ...createWorkingTreeLsTool(roots.cwd), constrainedSampling: sampling }),
      );
      const missingBrowserEnv = inProcessBrowserEnv(input.browserEnv);
      if (missingBrowserEnv !== undefined) {
        customTools.push(defineTool(createBashToolDefinition(roots.cwd, {
          spawnHook: (context) => ({ ...context, env: { ...context.env, ...missingBrowserEnv } }),
        })));
      }
    }
    if (functionAttachments.length > 0) {
      const projectRoot = functionCatalogRoot(input);
      const resolved = await resolveFunctionTools({
        projectRoot,
        attachments: functionAttachments,
        execution: () => ({
          stage: runtimeStageId(input),
          attempt: roots.attempt ?? 1,
          ...(input.runId !== undefined ? { run: input.runId } : {}),
        }),
        place: stageFunctionCallPlace({
          runWorkspaceDir: roots.runWorkspaceDir,
          stageId: runtimeStageId(input),
          attempt: roots.attempt,
          checkoutRoot: roots.checkoutRoot,
          cwd: roots.cwd,
          containerName: roots.containerName,
          containerDockerBin: roots.containerDockerBin,
          synced: false,
        }),
      });
      if (!resolved.ok) return failAfterAttach(resolved.reason);
      const reserved = new Set([
        ...tools,
        "read",
        "write",
        "edit",
        "bash",
        "grep",
        "find",
        "ls",
        "working_state",
      ]);
      for (const tool of resolved.tools) {
        if (reserved.has(tool.name)) {
          return failAfterAttach(`Function tool "${tool.name}" collides with an existing tool`);
        }
        reserved.add(tool.name);
        customTools.push(defineTool({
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
        }));
        tools.push(tool.name);
      }
    }
    if (hostLogin.length > 0) {
      const listed = await listStageMcpTools({
        runId: input.runId,
        stageId: runtimeStageId(input),
        attempt: roots.attempt,
        stage: input.stage,
      });
      if (!listed.ok) return failAfterAttach(listed.code);
      for (const tool of listed.tools) {
        const name = stageMcpSessionToolName(tool.server, tool.name);
        if (tools.includes(name)) return failAfterAttach(`MCP tool "${name}" collides with an existing tool`);
        customTools.push(defineTool({
          name,
          label: name,
          description: tool.description ?? name,
          parameters: Type.Unsafe(tool.inputSchema ?? { type: "object" }),
          constrainedSampling: { type: "json_schema", strict: "prefer" },
          execute: async (_callId: string, args: unknown) => {
            const view = await callStageMcpTool({
              runId: input.runId,
              stageId: runtimeStageId(input),
              attempt: roots.attempt,
              stage: input.stage,
              server: tool.server,
              tool: tool.name,
              arguments: args,
            });
            const text = view.ok ? view.text : view.code;
            return {
              content: [{ type: "text" as const, text }],
              details: view.ok ? {} : { code: view.code },
              ...(view.ok ? {} : { isError: true as const }),
            };
          },
        }));
        tools.push(name);
      }
    }

    return {
      sessionManager,
      modelRuntime,
      settingsManager,
      loader,
      tools,
      customTools,
      emitDefName: emitDef.name,
      ...(askDef ? { askOperatorDefName: askDef.name } : {}),
      artifactDefName: artifactDef.name,
      restoreProvider,
      capture,
      usage,
      askWaitChannel,
      connecting: attached.connecting,
      cancelConnecting: attached.cancel,
    };
  } catch (err) {
    attached?.cancel?.();
    restoreProvider?.();
    if (err instanceof StageMcpError) {
      return { ok: false, reason: err.message };
    }
    throw err;
  }
}

function isStageRunResult(
  value: StageSessionWiring | StageRunResult,
): value is StageRunResult {
  return "ok" in value;
}

/**
 * Reconstruct an equivalent Pi session after process loss and inject the
 * operator answer into conversation context (R5, R9, R10 / KTD5).
 * Does not auto-continue the model turn — U4 owns the yield loop.
 */
export async function reconstructStageSessionForAnswer(
  input: StageRunInput,
  answer: OpaqueAnswer,
  modelAccess: ModelAccess = createStageModelAccess(),
): Promise<ReconstructedStageSession> {
  const sessionManager = await openStageSessionManager(
    input.roots,
    runtimeStageId(input),
  );
  const sessionFile = ensureStageSessionFlushed(sessionManager, runtimeStageId(input));

  let injection: InjectOpaqueAnswerResult;
  try {
    injection = injectOpaqueAnswerIntoSession(sessionManager, answer);
  } catch (err) {
    throw new StageSessionReconstructError(
      `failed to inject answer into stage session: ${sessionFile}`,
      { stageId: runtimeStageId(input), sessionFile, cause: err },
    );
  }

  const wiring = await prepareStageSessionWiring(input, sessionManager, modelAccess);
  if (isStageRunResult(wiring)) {
    throw new StageSessionReconstructError(
      wiring.ok === false ? wiring.reason : "stage session reconstruct failed",
      { stageId: runtimeStageId(input), sessionFile },
    );
  }

  let session: AgentSession | undefined;
  try {
    const created = await createPiAgentSession({
      cwd: input.roots.cwd,
      agentDir: input.roots.agentDir,
      modelRuntime: wiring.modelRuntime,
      tools: wiring.tools,
      customTools: wiring.customTools,
      resourceLoader: wiring.loader,
      sessionManager,
      settingsManager: wiring.settingsManager,
    });
    session = created.session;
    await session.bindExtensions({});
    if (wiring.connecting !== undefined) {
      await wiring.connecting;
    }

    const resolved = resolveCliModel({
      cliModel: input.stage.model,
      modelRuntime: wiring.modelRuntime,
    });
    if (resolved.error || !resolved.model) {
      throw new StageSessionReconstructError(
        resolved.error ?? `Model not found: ${input.stage.model}`,
        { stageId: runtimeStageId(input), sessionFile },
      );
    }
    await session.setModel(resolved.model);
    if (resolved.thinkingLevel) {
      session.setThinkingLevel(resolved.thinkingLevel);
    }
    await input.onResolvedModel?.({
      stageId: runtimeStageId(input),
      model: resolved.model.id,
      ...(resolved.thinkingLevel !== undefined
        ? { thinkingLevel: resolved.thinkingLevel }
        : {}),
    });

    const liveSession = session;
    return {
      session: liveSession,
      sessionManager,
      sessionFile,
      injection,
      restore: () => {
        wiring.restoreProvider?.();
      },
      shutdown: async () => {
        await shutdownSession(liveSession);
        wiring.restoreProvider?.();
      },
    };
  } catch (err) {
    wiring.cancelConnecting?.();
    await shutdownSession(session);
    wiring.restoreProvider?.();
    if (err instanceof StageSessionReconstructError) throw err;
    throw new StageSessionReconstructError(
      `failed to reconstruct stage session: ${
        err instanceof Error ? err.message : String(err)
      }`,
      { stageId: runtimeStageId(input), sessionFile, cause: err },
    );
  }
}

async function bindStageSession(
  input: StageRunInput,
  sessionManager: SessionManager,
  wiring: StageSessionWiring,
): Promise<AgentSession | StageRunResult> {
  const { roots } = input;
  const created = await createPiAgentSession({
    cwd: roots.cwd,
    agentDir: roots.agentDir,
    modelRuntime: wiring.modelRuntime,
    tools: wiring.tools,
    customTools: wiring.customTools,
    resourceLoader: wiring.loader,
    sessionManager,
    settingsManager: wiring.settingsManager,
  });
  const session = created.session;
  ensureStageSessionFlushed(sessionManager, runtimeStageId(input));
  try {
    await session.bindExtensions({});
    if (wiring.connecting !== undefined) {
      await wiring.connecting;
    }
  } catch (err) {
    wiring.cancelConnecting?.();
    await shutdownSession(session);
    if (err instanceof StageMcpError) {
      return { ok: false, reason: err.message };
    }
    throw err;
  }

  const resolved = resolveCliModel({
    cliModel: input.stage.model,
    modelRuntime: wiring.modelRuntime,
  });
  if (resolved.error || !resolved.model) {
    await shutdownSession(session);
    return {
      ok: false,
      reason: resolved.error ?? `Model not found: ${input.stage.model}`,
    };
  }

  try {
    await session.setModel(resolved.model);
    if (resolved.thinkingLevel) {
      session.setThinkingLevel(resolved.thinkingLevel);
    }
    await input.onResolvedModel?.({
      stageId: runtimeStageId(input),
      model: resolved.model.id,
      ...(resolved.thinkingLevel !== undefined
        ? { thinkingLevel: resolved.thinkingLevel }
        : {}),
    });
  } catch (err) {
    await shutdownSession(session);
    return {
      ok: false,
      reason: err instanceof Error ? err.message : String(err),
    };
  }

  return session;
}

function syncAgentMessagesFromSession(
  session: AgentSession,
  sessionManager: SessionManager,
): void {
  session.agent.state.messages = sessionManager.buildSessionContext().messages;
}

/**
 * The stage worker's own model access. A stage's `roots.authPath` is its per-attempt binding; with none, Pi's
 * own default location applies, as it did before model access existed.
 */
export function createStageModelAccess(): ModelAccess {
  return createLocalModelAccess({ resolveAuthPath: () => path.join(getAgentDir(), "auth.json") });
}

export class PiAgentAdapter implements StagePort {
  constructor(private readonly modelAccess: ModelAccess = createStageModelAccess()) {}

  openStage(input: StageRunInput): StageHandle {
    const timeoutMs = input.timeoutMs ?? DEFAULT_STAGE_TIMEOUT_MS;
    const independence = stageIndependencePolicy(input.stage.independence);
    const askWaitChannel = new AskOperatorWaitChannel();
    const sessionFile = resolveStageSessionFile(input);
    const sessionMode: StageSessionMode = input.sessionMode ?? "fresh";

    let sessionManager: SessionManager | undefined;
    let resumeWaiting = false;
    let feedbackResume = false;
    let timeoutResume = false;
    let forceNewSession = sessionMode === "new_session";

    if (sessionMode === "feedback_resume") {
      if (input.feedbackLoopContext === undefined) {
        throw new StageSessionReconstructError(
          `feedback_resume requires feedbackLoopContext: ${sessionFile}`,
          { stageId: runtimeStageId(input), sessionFile },
        );
      }
      if (!existsSync(sessionFile)) {
        throw new StageSessionReconstructError(
          `stage session file missing for feedback_resume: ${sessionFile}`,
          { stageId: runtimeStageId(input), sessionFile },
        );
      }
      try {
        sessionManager = SessionManager.open(
          sessionFile,
          path.dirname(sessionFile),
          input.roots.cwd,
        );
      } catch (err) {
        throw new StageSessionReconstructError(
          `stage session file corrupt or unreadable for feedback_resume: ${sessionFile}`,
          {
            stageId: runtimeStageId(input),
            sessionFile,
            cause: err,
          },
        );
      }
      ensureStageSessionFlushed(sessionManager, runtimeStageId(input));
      feedbackResume = true;
    } else if (sessionMode === "timeout_resume") {
      if (!existsSync(sessionFile)) {
        throw new StageSessionReconstructError(
          `stage session file missing for timeout_resume: ${sessionFile}`,
          { stageId: runtimeStageId(input), sessionFile },
        );
      }
      try {
        sessionManager = SessionManager.open(
          sessionFile,
          path.dirname(sessionFile),
          input.roots.cwd,
        );
      } catch (err) {
        throw new StageSessionReconstructError(
          `stage session file corrupt or unreadable for timeout_resume: ${sessionFile}`,
          {
            stageId: runtimeStageId(input),
            sessionFile,
            cause: err,
          },
        );
      }
      ensureStageSessionFlushed(sessionManager, runtimeStageId(input));
      timeoutResume = true;
    } else if (sessionMode !== "new_session") {
      if (sessionMode === "waiting_resume" || existsSync(sessionFile)) {
        if (existsSync(sessionFile)) {
          try {
            sessionManager = SessionManager.open(
              sessionFile,
              path.dirname(sessionFile),
              input.roots.cwd,
            );
          } catch (err) {
            throw new StageSessionReconstructError(
              `stage session file corrupt or unreadable for resume: ${sessionFile}`,
              {
                stageId: runtimeStageId(input),
                sessionFile,
                cause: err,
              },
            );
          }
          ensureStageSessionFlushed(sessionManager, runtimeStageId(input));
          if (!findOpenToolCall(sessionManager)) {
            throw new StageSessionReconstructError(
              `stage session has no open tool call for resume: ${sessionFile}`,
              { stageId: runtimeStageId(input), sessionFile },
            );
          }
          resumeWaiting = true;
        } else {
          throw new StageSessionReconstructError(
            `stage session file missing for resume: ${sessionFile}`,
            { stageId: runtimeStageId(input), sessionFile },
          );
        }
      }
    }

    let session: AgentSession | undefined;
    let wiring: StageSessionWiring | undefined;
    let unsubscribeProgress: (() => void) | undefined;
    let prepareError: StageRunResult | undefined;
    let closing = false;

    const preparePromise = (async () => {
      if (forceNewSession) {
        await mkdir(path.dirname(sessionFile), { recursive: true });
        await writeFile(sessionFile, "");
        sessionManager = undefined;
      }
      if (!sessionManager) {
        sessionManager = await createStageSessionManager(
          input.roots,
          runtimeStageId(input),
          sessionFile,
        );
      }
      const prepared = await prepareStageSessionWiring(
        input,
        sessionManager,
        this.modelAccess,
        askWaitChannel,
      );
      if (isStageRunResult(prepared)) {
        prepareError = prepared;
        return;
      }
      wiring = prepared;
      const bound = await bindStageSession(input, sessionManager, wiring);
      if (bound && typeof bound === "object" && "ok" in bound) {
        prepareError = bound;
        wiring.restoreProvider?.();
        wiring = undefined;
        return;
      }
      session = bound;
      unsubscribeProgress = attachStageProgress(
        session,
        input.onActivity,
        wiring.usage,
        input.onAssistantTextDelta,
      );
    })();

    const runWithTimeout = async (
      work: () => Promise<void>,
    ): Promise<StageRunResult> => {
      await preparePromise;
      if (prepareError) return prepareError;
      if (!session || !wiring || !sessionManager) {
        return { ok: false, reason: "stage session failed to prepare" };
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const live = session;
        const capture = wiring.capture;
        const emitToolName = wiring.emitDefName;
        const turns: StageTurnSession = {
          prompt: (text) => live.prompt(text),
          get messages() {
            return live.messages ?? live.agent?.state?.messages ?? [];
          },
        };
        const workPromise = (async () => {
          await work();
          return remindUntilEmitted(turns, capture, {
            emitToolName,
            shouldStop: () => closing || controller.signal.aborted,
            policy: independence,
          });
        })();
        const abortPromise = new Promise<never>((_, reject) => {
          controller.signal.addEventListener("abort", () => {
            void session?.abort();
            reject(new Error(stageTimeoutReason(timeoutMs)));
          });
        });
        const outcome = await Promise.race([workPromise, abortPromise]);
        return { ...resultFromCapture(capture, outcome.providerError), usage: wiring.usage };
      } catch (err) {
        if (sessionManager) {
          ensureStageSessionFlushed(sessionManager, runtimeStageId(input));
        }
        if (wiring.capture.envelope && isAdvancingEnvelope(wiring.capture.envelope)) {
          return { ok: true, envelope: wiring.capture.envelope, usage: wiring.usage };
        }
        return {
          ok: false,
          reason: err instanceof Error ? err.message : String(err),
          envelope: wiring.capture.envelope,
          usage: wiring.usage,
        };
      } finally {
        clearTimeout(timer);
      }
    };

    return createConnectedAskWaitStageHandle({
      stageId: runtimeStageId(input),
      askWaitChannel,
      onBeforeWaitYield: () => {
        if (sessionManager) {
          ensureStageSessionFlushed(sessionManager, runtimeStageId(input));
        }
      },
      run: async () => {
        return runWithTimeout(async () => {
          if (feedbackResume) {
            syncAgentMessagesFromSession(session!, sessionManager!);
            await session!.prompt(composeFeedbackResumePrompt(input));
            return;
          }
          if (timeoutResume) {
            syncAgentMessagesFromSession(session!, sessionManager!);
            if (findOpenToolCall(sessionManager!)) {
              injectOpaqueAnswerIntoSession(
                sessionManager!,
                TIMEOUT_ABORT_TOOL_RESULT,
              );
              syncAgentMessagesFromSession(session!, sessionManager!);
            }
            await session!.prompt(composeTimeoutResumePrompt());
            return;
          }
          await session!.prompt(composeStagePiKickoffPrompt(input));
        });
      },
      resume: resumeWaiting
        ? {
            onDeliver: (answer) => {
              if (!sessionManager) {
                throw new StageSessionReconstructError(
                  "stage session missing during resume deliver",
                  { stageId: runtimeStageId(input), sessionFile },
                );
              }
              injectOpaqueAnswerIntoSession(sessionManager, answer);
              if (session) {
                syncAgentMessagesFromSession(session, sessionManager);
              }
            },
            continueRun: async () => {
              return runWithTimeout(async () => {
                if (!session || !sessionManager) {
                  throw new StageSessionReconstructError(
                    "stage session missing during resume continue",
                    { stageId: runtimeStageId(input), sessionFile },
                  );
                }
                syncAgentMessagesFromSession(session, sessionManager);
                await session.agent.continue();
              });
            },
          }
        : undefined,
      onClose: async (closeOptions) => {
        closing = true;
        await preparePromise.catch(() => undefined);
        if (closeOptions?.park) {
          if (sessionManager) {
            ensureStageSessionFlushed(sessionManager, runtimeStageId(input));
            if (askWaitChannel.hasPending) {
              await repairPrematureAskOperatorClosure(sessionFile);
            }
          }
          return;
        }
        askWaitChannel.rejectPending(PREMATURE_ASK_OPERATOR_CLOSE);
        unsubscribeProgress?.();
        await shutdownSession(session);
        wiring?.restoreProvider?.();
      },
    });
  }

  async runStage(input: StageRunInput): Promise<StageRunResult> {
    return runStageViaOpen(this, input);
  }
}

