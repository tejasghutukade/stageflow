/**
 * Pi implementation of StagePort.
 *
 * One stage = one session step (`openSessionStep`, single-shot SDK path, not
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
 * The session itself is opened by `openSessionStep` (`sessionStep.ts`); this
 * file keeps the stage-specific parts: envelope contract, stage tools, MCP
 * filtering, browser and the HITL yield loop.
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
  type ExtensionFactory,
  type DefaultResourceLoader,
  defineTool,
  getAgentDir,
  SessionManager,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { createHostModelAccess, createLocalModelAccess } from "../models/localModelAccess.js";
import type { ModelAccess } from "../models/modelAccess.js";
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
import { UNREQUESTED_MCP_ADAPTER_TOOLS } from "./piIsolatedMcp.js";
import { isMcpToolRefusal } from "./mcpToolGate.js";
import {
  createToolOutputBudgetExtension,
  STAGEFLOW_TOOL_OUTPUT_EXTENSION_NAME,
} from "./toolOutputBudgetExtension.js";
import { TOOL_OUTPUT_ARTIFACT_DIR } from "./toolOutputSpill.js";
import { readCheckoutAgentsContext } from "./checkoutContext.js";
import {
  openSessionStep,
  type ModelRemap,
  SESSION_BUILTIN_TOOL_NAMES,
  type SessionBuiltinTools,
  type SessionStep,
  type SessionStepFailure,
} from "./sessionStep.js";
import type { ProviderFailure } from "./providerProbe.js";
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
import { createEditStageArtifactTool } from "../tools/editStageArtifact.js";
import { createArtifactNameHint } from "./artifactNameHint.js";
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
import { runtimeStageId, runStageViaOpen } from "./port.js";
import type { StageGateKind } from "../types/stage.js";
import {
  compactionActivityEvent,
  type CompactionEndSessionEvent,
} from "./compactionEvents.js";
import { emptyStageUsage, type StageUsage } from "../types/usage.js";
import {
  TIMEOUT_ABORT_TOOL_RESULT,
  composeTimeoutResumePrompt,
  stageStallReason,
  stageTimeoutReason,
} from "./stageTimeout.js";
import { createStallWatchdog, DEFAULT_STALL_SECONDS } from "./stallWatchdog.js";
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
import {
  mcpExtensionTools,
  mcpToolMetadataMissing,
  prepareProviderForSession,
} from "./piSessionAssembly.js";
import {
  ASK_OPERATOR_TOOL_NAME,
  PUBLISH_ARTIFACT_TOOL_NAME,
  STAGE_BUILTIN_TOOL_NAMES,
  editArtifactToolNameFor,
  stageBuiltinToolNames,
  type StageBuiltinToolName,
} from "../tools/stageToolNames.js";
import { bindableFunctionsFromAttachments } from "../artifacts/bindable.js";
import { createPublishArtifactTool } from "../tools/publishArtifact.js";
import { genUiPublishPrompt } from "../genui/prompt.js";
import { WORKING_STATE_GUIDANCE } from "../compaction/workingState.js";
import { inProcessBrowserEnv, SANDBOX_MOUNT_PATH, sandboxBrowserEnv } from "../runtime/sandboxContainer.js";
import { createContainerToolExecutor } from "../toolExecutor/container.js";
import { createLocalToolExecutor } from "../toolExecutor/local.js";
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
/** Cursor's native tools are not Pi's, so `--tools` and the stage tool list do not take them away. */
const CURSOR_BUILTIN_TOOLS_REASON =
  "stage uses a cursor/... model, and Cursor runs its own file and shell tools; this Host limits its stages' built-in tools, which cannot be applied to them";

/** Refusal for a browser stage on a Host that leaves out `bash`, the only way to drive the browser. */
export function browserNeedsBash(input: StageRunInput): string | undefined {
  if (input.stage.browser === undefined || stageBuiltinToolNames(input.builtinTools).includes("bash")) return undefined;
  return "stage declares a browser, which runs through bash; this Host leaves bash out of its stages' tools";
}

/** The "that name is an artifact" error for this attempt's `read` and `edit`. */
export function stageArtifactNameHint(input: StageRunInput, writeToolName: string) {
  return createArtifactNameHint({
    runWorkspaceDir: input.roots.runWorkspaceDir,
    stageId: runtimeStageId(input),
    attempt: input.roots.attempt ?? 1,
    cwd: input.roots.containerName !== undefined ? SANDBOX_MOUNT_PATH : input.roots.cwd,
    writeToolName,
    editToolName: editArtifactToolNameFor(writeToolName),
    readable: input.roots.containerName === undefined && stageBuiltinToolNames(input.builtinTools).includes("read"),
  });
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
  builtinTools?: readonly StageBuiltinToolName[],
): string[] {
  const tools: string[] = [...stageBuiltinToolNames(builtinTools), emitToolName];
  if (Array.isArray(gateKinds) && gateKinds.length > 0) {
    tools.push(askOperatorToolName);
  }
  if (artifactToolName) {
    tools.push(artifactToolName, editArtifactToolNameFor(artifactToolName));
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
};

/**
 * Adapter-edge routing: stream deltas to the observer, map milestones to
 * StageActivityEvent. Verbose thinking / live tool partials go to observer
 * hooks (stderr streams + coalesced/throttled persist via onActivity).
 */
export function routeSessionEventToProgress(
  event: Record<string, unknown>,
  options: RouteSessionEventToProgressOptions,
): void {
  const { observer, verbose } = options;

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
    routeSessionEventToProgress(raw, { observer, verbose });
    if (raw.type === "compaction_end") {
      lastContextPercent = -1;
      const end = raw as unknown as CompactionEndSessionEvent;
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
  toolDisplayNames: Partial<Record<StageBuiltinToolName, string>> = {},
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
  const allowed = stageBuiltinToolNames(input.builtinTools);
  const named = (...names: StageBuiltinToolName[]) =>
    names.filter((name) => allowed.includes(name)).map((name) => toolDisplayNames[name] ?? name);
  const builtins = named(...STAGE_BUILTIN_TOOL_NAMES);
  const spillReaders = [
    ...(allowed.includes("read") ? ["Read"] : []),
    ...(allowed.includes("grep") ? [allowed.includes("read") ? "grep" : "Grep"] : []),
  ];
  const readSpillGuidance = spillReaders.length > 0 ? ` ${spillReaders.join(" or ")} that file;` : "";
  const builtinFolder = sandboxed
    ? "/workspace inside the sandbox"
    : input.roots.mode === "bound"
      ? "the project checkout"
      : `the stage working folder ${input.roots.cwd}`;
  const artifactToolGuidance =
    artifactToolName === undefined
      ? []
      : [
          `Change artifacts only with the artifact tools: ${artifactToolName} writes a whole file and ${editArtifactToolNameFor(artifactToolName)} replaces text in one you already wrote, leaving the rest as it is. Both take a path relative to ${attemptArtifactsPath}.`,
          ...(builtins.length > 0
            ? [
                `The built-in tools (${builtins.join(", ")}) work in ${builtinFolder}, not in the artifacts folder: an artifact's bare name there is a different file or none.`,
              ]
            : []),
        ];
  const deskTools = named("read", "write", "edit");
  const searchTools = named("grep", "find", "ls");
  const scratchWriters = named("bash", "write", "edit");
  const toolOutputGuidance =
    Object.keys(input.resolvedMcpServers ?? {}).length > 0 ||
    (input.stage.email?.length ?? 0) > 0
      ? `Large tool results are saved automatically as stage artifacts under ${attemptArtifactsPath}${TOOL_OUTPUT_ARTIFACT_DIR}/. The tool result names the path.${readSpillGuidance}${spillReaders.length > 0 ? " do" : " Do"} not copy tool output into ${artifactToolName ?? "an artifact"}.`
      : "";
  const artifactGuidance = sandboxed
    ? [
        [
          "Sandbox desk: /workspace.",
          deskTools.length > 0 ? `${listNames(deskTools)} run only inside that desk.` : "",
          searchTools.length > 0 ? `${listNames(searchTools)} search that desk.` : "",
        ].filter(Boolean).join(" "),
        input.roots.readonlyDir
          ? [
              `One folder is mounted read-only at ${input.roots.readonlyDir}.`,
              deskTools.length + searchTools.length > 0 ? "Read the files there." : "",
              searchTools.length > 0 ? `${listNames(searchTools)} can search that folder.` : "",
              changeApproach
                ? OPEN_CHANGE_APPROACH_INSTRUCTION
                : "If a file you were given is not in that folder, stop and say so. Do not create stand-in documents.",
            ].filter(Boolean).join(" ")
          : "The host filesystem is not mounted.",
        input.roots.checkoutRoot
          ? `Checkout: /workspace/checkout. The host checkout path is not mounted.`
          : "This stage has no checkout. Scratch files go in /workspace/work.",
        `Scratch space is /workspace/work. Desk /workspace/artifacts is not durable${
          scratchWriters.length > 0 ? ` — ${scratchWriters.join(" or ")} writes there do not persist for emit or the next stage` : ""
        }.`,
        artifactToolName !== undefined
          ? `Durable stage artifacts only via ${artifactToolName} (path relative to ${attemptArtifactsPath}). Use the returned run-relative path in ${emitToolName}.`
          : `Durable stage artifacts belong under ${attemptArtifactsPath} relative to the run folder.`,
        ...artifactToolGuidance,
        formatGrantedArtifacts(input.roots.artifactGrants),
      ].join("\n")
    : input.roots.mode === "bound" && artifactToolName !== undefined
      ? [
          `Project checkout (agent cwd): ${input.roots.checkoutRoot}`,
          `Factory run workspace: ${input.roots.runWorkspaceDir}`,
          builtins.length > 0
            ? `Builtin tools (${listNames(builtins)}) are for work inside the project checkout.`
            : undefined,
          skillBaseDir !== undefined && named("read", "bash").length > 0
            ? `Absolute ${named("read", "bash").join(" and ")} against ${skillBaseDir} are in bounds for the linked skill.`
            : undefined,
          `Create factory stage artifacts only with ${artifactToolName} (path relative to ${attemptArtifactsPath}). Use the returned run-relative path in ${emitToolName}.`,
          ...artifactToolGuidance,
        ]
          .filter(Boolean)
          .join("\n")
      : artifactToolName !== undefined
        ? [
            `Create factory stage artifacts with ${artifactToolName} (path relative to ${attemptArtifactsPath}). Use the returned run-relative path in ${emitToolName}.`,
            ...artifactToolGuidance,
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

function listNames(names: string[]): string {
  if (names.length < 3) return names.join(" and ");
  return `${names.slice(0, -1).join(", ")}, and ${names.at(-1)}`;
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
  toolDisplayNames?: Partial<Record<StageBuiltinToolName, string>>,
): string {
  const body = buildUserPrompt(
    input,
    emitToolName,
    emitHintOverride,
    artifactToolName,
    toolDisplayNames,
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

export { mcpToolMetadataMissing };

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

/** `provider error: <class>: <short text>`, naming both ids when a remapped model was not found. */
export function providerErrorReason(failure: ProviderFailure, remapped?: ModelRemap): string {
  const { detail, text } = failure;
  const remap =
    remapped !== undefined && detail.class === "model_not_found"
      ? `${remapped.authored} resolved to ${remapped.resolved}, which returned ${detail.status ?? "model not found"}. `
      : "";
  return `provider error: ${detail.class}: ${remap}${text}`;
}

function resultFromCapture(
  capture: EmitCapture,
  providerError?: string,
  failure?: ProviderFailure,
  remapped?: ModelRemap,
): StageRunResult {
  if (providerError !== undefined && !capture.envelope) {
    return failure === undefined
      ? { ok: false, reason: `provider error: ${providerError}` }
      : { ok: false, reason: providerErrorReason(failure, remapped), providerError: failure.detail };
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

/**
 * The messages a turn retried after a Host restart starts from: the session's messages up to its
 * last complete one. A trailing `aborted` or `error` assistant reply is an incomplete turn; Pi's
 * providers skip such replies too.
 */
function messagesBeforeIncompleteTurn<T>(messages: readonly T[]): T[] {
  let end = messages.length;
  while (end > 0) {
    const message = messages[end - 1] as { role?: unknown; stopReason?: unknown };
    if (message.role !== "assistant" || (message.stopReason !== "aborted" && message.stopReason !== "error")) break;
    end -= 1;
  }
  return messages.slice(0, end);
}

function lastMessageRole(messages: readonly unknown[]): string | undefined {
  const last = messages[messages.length - 1] as { role?: unknown } | undefined;
  return typeof last?.role === "string" ? last.role : undefined;
}

/** What an open tool call gets when a Host restart reopens its attempt: the call stopped with the Host. */
export const HOST_RESTART_TOOL_RESULT =
  "The Host restarted while this tool call was running, so it did not finish and its result is lost. Check what it changed before you run it again.";

/** Every tool call in the session that has no result yet, oldest first. */
function openToolCalls(sessionManager: SessionManager): OpenToolCall[] {
  const answered = new Set<string>();
  const calls: OpenToolCall[] = [];
  for (const entry of sessionManager.buildContextEntries()) {
    if (entry.type !== "message") continue;
    const message = entry.message as { role?: string; toolCallId?: string; content?: unknown };
    if (message.role === "toolResult" && typeof message.toolCallId === "string") {
      answered.add(message.toolCallId);
      continue;
    }
    if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
    for (const block of message.content) {
      const call = block as { type?: string; id?: unknown; name?: unknown } | null;
      if (call?.type === "toolCall" && typeof call.id === "string" && typeof call.name === "string") {
        calls.push({ toolCallId: call.id, toolName: call.name });
      }
    }
  }
  return calls.filter((call) => !answered.has(call.toolCallId));
}

/**
 * Close the open tool calls no operator answer can complete (every one but `ask_operator`).
 * Returns how many it closed.
 */
function closeUnanswerableToolCalls(sessionManager: SessionManager): number {
  const unanswerable = openToolCalls(sessionManager).filter((call) => call.toolName !== ASK_OPERATOR_TOOL_NAME);
  for (const call of unanswerable) {
    sessionManager.appendMessage({
      role: "toolResult",
      toolCallId: call.toolCallId,
      toolName: call.toolName,
      content: [{ type: "text", text: HOST_RESTART_TOOL_RESULT }],
      isError: true,
      timestamp: Date.now(),
    });
  }
  return unanswerable.length;
}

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
  step: SessionStep;
  emitDefName: string;
  askOperatorDefName?: string;
  artifactDefName?: string;
  restoreProvider?: () => void;
  /** Kills every process group the stage's tools started (`inprocess` mode only). */
  killToolProcesses: () => void;
  capture: EmitCapture;
  usage: StageUsage;
  askWaitChannel: AskOperatorWaitChannel;
  /** Set when the stage's model ref was matched to another model id. */
  remapped?: ModelRemap;
};

/** A wiring failure, with the session step's failure kind for the answer reconstruct's message. Never a stage result. */
type StageWiringFailure = Extract<StageRunResult, { ok: false }> & {
  sessionStepFailure?: SessionStepFailure["kind"];
};

async function prepareStageSessionWiring(
  input: StageRunInput,
  sessionManager: SessionManager,
  modelAccess: ModelAccess,
  existingAskWaitChannel?: AskOperatorWaitChannel,
  openRouterMaxTokens?: number,
): Promise<StageSessionWiring | StageWiringFailure> {
  const { roots } = input;
  if (stageMcpAllowlistRestricts(input.stage) && isCursorModelRef(input.stage.model ?? "")) {
    return { ok: false, reason: STAGE_MCP_NATIVE_TOOLS_REASON };
  }
  if (
    isCursorModelRef(input.stage.model ?? "") &&
    stageBuiltinToolNames(input.builtinTools).length < STAGE_BUILTIN_TOOL_NAMES.length
  ) {
    return { ok: false, reason: CURSOR_BUILTIN_TOOLS_REASON };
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
    !(await readCursorApiKey(process.env, undefined, input.owner))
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

  const editDef = createEditStageArtifactTool({
    runWorkspaceDir: roots.runWorkspaceDir,
    stageId: runtimeStageId(input),
    attempt: roots.attempt ?? 1,
  });
  const editTool = defineTool({
    ...editDef,
    constrainedSampling: { type: "json_schema", strict: "prefer" },
  });

  const publishOptIn = input.stage.artifacts?.publish === true && input.publishArtifact !== undefined;
  const publishDef = publishOptIn
    ? createPublishArtifactTool({
        owner: input.owner,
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

  const browserRefusal = browserNeedsBash(input);
  if (browserRefusal !== undefined) {
    return { ok: false, reason: browserRefusal };
  }

  const preparedProvider = prepareProviderForSession(provider, input.stage.model);
  if (!preparedProvider.ok) {
    return { ok: false, reason: preparedProvider.error };
  }
  const additionalExtensionPaths = preparedProvider.extensionPaths;
  let killToolProcesses: (() => void) | undefined;
  const restoreProvider = () => {
    preparedProvider.restore?.();
    killToolProcesses?.();
  };

  try {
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
    const checkoutContext = await readCheckoutAgentsContext(input);
    let remapped: ModelRemap | undefined;
    const opened = await openSessionStep({
      owner: input.owner,
      purpose: "stage",
      modelAccess,
      ...(openRouterMaxTokens !== undefined ? { openRouterMaxTokens } : {}),
      // The run and stage attempt this model runtime serves, for model access that records usage.
      attribution: {
        ...(input.runId !== undefined ? { runId: input.runId } : {}),
        attemptId: `${runtimeStageId(input)}#${roots.attempt ?? 1}`,
      },
      ...(roots.authPath && input.execEnv === undefined
        ? { binding: { authPath: roots.authPath } }
        : {}),
      modelRef: input.stage.model ?? "",
      ...(input.frozenThinkingLevel !== undefined
        ? { defaultThinkingLevel: input.frozenThinkingLevel as Parameters<typeof openSessionStep>[0]["defaultThinkingLevel"] }
        : {}),
      cwd: roots.cwd,
      agentDir: roots.agentDir,
      sessionManager,
      systemPrompt: composeStagePiSystemPrompt(
        input,
        emitDef.name,
        provider?.emitToolHint?.(emitDef.name),
        artifactDef.name,
        checkoutContext,
      ),
      systemPromptIncludesGuidance: true,
      context: {
        workingState: true,
        independence: stageIndependencePolicy(input.stage.independence).level,
      },
      leadingExtensions: (contextWiring) => [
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
            builtinTools: stageBuiltinToolNames(input.builtinTools),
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
              editDef.name,
              askDef?.name ?? ASK_OPERATOR_TOOL_NAME,
              ...(publishDef !== undefined ? [publishDef.name] : []),
            ]),
          }),
        },
      ],
      extensionPaths: additionalExtensionPaths,
      skillPaths: additionalSkillPaths,
      mcp: { servers: mcpSnapshot, hostTools: hostLogin.length > 0 },
      onSessionCreated: () => {
        ensureStageSessionFlushed(sessionManager, runtimeStageId(input));
      },
      onResolvedModel: (resolved) => {
        if (resolved.remapped !== undefined) {
          remapped = resolved.remapped;
          input.onActivity?.({ event: "model_remapped", ...resolved.remapped });
        }
        return input.onResolvedModel?.({ stageId: runtimeStageId(input), ...resolved });
      },
      usage,
      tools: async ({ loader, wiring: contextWiring, mcpAttached }) => {
        const skillDiagnostics = loader
          .getSkills()
          .diagnostics.filter((d) => d.type === "error" || d.type === "collision");
        if (skillDiagnostics.length > 0) {
          return `Failed to load skill(s): ${skillDiagnostics
            .map((d) => (d.path !== undefined ? `${d.path}: ${d.message}` : d.message))
            .join("; ")}`;
        }
        if (
          input.stage.skill !== undefined &&
          !loader.getSkills().skills.some((skill) => skill.name === input.stage.skill)
        ) {
          return `Skill "${input.stage.skill}" is not installed`;
        }

        const customTools: ToolDefinition[] = askTool
          ? [emitTool, askTool, artifactTool, editTool]
          : [emitTool, artifactTool, editTool];
        if (publishTool) customTools.push(publishTool);
        const tools = resolveStageToolNames(
          emitDef.name,
          artifactDef.name,
          askDef?.name ?? ASK_OPERATOR_TOOL_NAME,
          gateKinds,
          publishTool !== undefined,
          input.builtinTools,
        );
        tools.push(...contextWiring.toolNames);
        if (mcpAttached) {
          const mcpTools = collectMcpExtensionToolNames(loader);
          if (!mcpTools.ok) {
            return `MCP adapter registered unrequested tool(s): ${mcpTools.unrequested.join(", ")}`;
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
        const builtins: SessionBuiltinTools = {
          ...stageBuiltinTools(input, (kill) => {
            killToolProcesses = kill;
          }),
          missingFileHint: stageArtifactNameHint(input, artifactDef.name),
        };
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
          if (!resolved.ok) return resolved.reason;
          const reserved = new Set([
            ...tools,
            ...SESSION_BUILTIN_TOOL_NAMES,
            "working_state",
          ]);
          for (const tool of resolved.tools) {
            if (reserved.has(tool.name)) {
              return `Function tool "${tool.name}" collides with an existing tool`;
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
        const hostMcpTools: string[] = [];
        if (hostLogin.length > 0) {
          const listed = await listStageMcpTools({
            runId: input.runId,
            stageId: runtimeStageId(input),
            attempt: roots.attempt,
            stage: input.stage,
          });
          if (!listed.ok) return listed.code;
          for (const tool of listed.tools) {
            const name = stageMcpSessionToolName(tool.server, tool.name);
            if (tools.includes(name)) return `MCP tool "${name}" collides with an existing tool`;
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
                // A refusal by the tool's setting says why.
                const text = view.ok ? view.text : isMcpToolRefusal(view.code) ? view.message : view.code;
                return {
                  content: [{ type: "text" as const, text }],
                  details: view.ok ? {} : { code: view.code },
                  ...(view.ok ? {} : { isError: true as const }),
                };
              },
            }));
            hostMcpTools.push(name);
            tools.push(name);
          }
        }
        return { names: tools, custom: customTools, mcpTools: hostMcpTools, builtins };
      },
    });
    if (!opened.ok) {
      restoreProvider();
      return {
        ok: false,
        reason: opened.failure.message,
        sessionStepFailure: opened.failure.kind,
      };
    }

    return {
      step: opened.step,
      emitDefName: emitDef.name,
      ...(askDef ? { askOperatorDefName: askDef.name } : {}),
      artifactDefName: artifactDef.name,
      restoreProvider,
      killToolProcesses: () => killToolProcesses?.(),
      capture,
      usage,
      askWaitChannel,
      ...(remapped !== undefined ? { remapped } : {}),
    };
  } catch (err) {
    restoreProvider();
    if (err instanceof StageMcpError) {
      return {
        ok: false,
        reason: err.message,
        sessionStepFailure: "mcp_connect_failed" as const,
      };
    }
    throw err;
  }
}

const RECONSTRUCT_PREFIX_FAILURE_KINDS = new Set<SessionStepFailure["kind"]>([
  "mcp_connect_failed",
  "set_model_failed",
]);

function stageSessionReconstructErrorMessage(wiring: StageWiringFailure): string {
  const reason = wiring.reason;
  const kind = wiring.sessionStepFailure;
  if (kind !== undefined && RECONSTRUCT_PREFIX_FAILURE_KINDS.has(kind)) {
    return `failed to reconstruct stage session: ${reason}`;
  }
  return reason;
}

/**
 * The stage's file and shell tools: the sandbox tools on the stage's container, or Pi's own on a local executor
 * rooted at the stage folder. A curated `execEnv` (`inprocess` mode) replaces the Host environment for every command,
 * and its process groups are killed when the stage closes.
 */
function stageBuiltinTools(
  input: StageRunInput,
  setKill: (kill: () => void) => void,
): SessionBuiltinTools {
  const { roots } = input;
  const workspace = {
    owner: input.owner,
    id: `${input.runId ?? "local"}:${runtimeStageId(input)}:${roots.attempt ?? 1}`,
  };
  if (roots.containerName !== undefined) {
    const browserEnv = sandboxBrowserEnv({ ...process.env, ...input.browserEnv });
    return {
      executor: createContainerToolExecutor({
        workspace: { ...workspace, root: SANDBOX_MOUNT_PATH },
        containerName: roots.containerName,
        ...(browserEnv !== undefined ? { shellEnv: browserEnv } : {}),
        ...(roots.containerDockerBin !== undefined
          ? { dockerBin: roots.containerDockerBin }
          : {}),
      }),
      ...(roots.readonlyDir !== undefined ? { readonlyDir: roots.readonlyDir } : {}),
      ...(input.stage.independence === "open"
        ? { missingFileGuidance: OPEN_CHANGE_APPROACH_INSTRUCTION }
        : {}),
    };
  }
  const missingBrowserEnv = inProcessBrowserEnv(input.browserEnv);
  const localExecutor = createLocalToolExecutor({
    workspace: { ...workspace, root: roots.cwd },
    ...(missingBrowserEnv !== undefined
      ? {
          spawnHook: (context) => ({
            ...context,
            env: { ...context.env, ...missingBrowserEnv },
          }),
        }
      : {}),
  });
  if (input.execEnv === undefined) return { executor: localExecutor };
  setKill(() => localExecutor.killProcessGroups());
  return { executor: localExecutor, env: input.execEnv };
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
  modelAccess: ModelAccess,
  openRouterMaxTokens?: number,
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

  let wiring: StageSessionWiring | StageRunResult;
  try {
    wiring = await prepareStageSessionWiring(input, sessionManager, modelAccess, undefined, openRouterMaxTokens);
  } catch (err) {
    throw new StageSessionReconstructError(
      `failed to reconstruct stage session: ${
        err instanceof Error ? err.message : String(err)
      }`,
      { stageId: runtimeStageId(input), sessionFile, cause: err },
    );
  }
  if (isStageRunResult(wiring)) {
    throw new StageSessionReconstructError(
      wiring.ok === false
        ? stageSessionReconstructErrorMessage(wiring)
        : "stage session reconstruct failed",
      { stageId: runtimeStageId(input), sessionFile },
    );
  }
  const live = wiring;
  return {
    session: live.step.session,
    sessionManager,
    sessionFile,
    injection,
    restore: () => {
      live.restoreProvider?.();
    },
    shutdown: async () => {
      await live.step.shutdown();
      live.restoreProvider?.();
    },
  };
}

function syncAgentMessagesFromSession(
  session: AgentSession,
  sessionManager: SessionManager,
): void {
  session.agent.state.messages = sessionManager.buildSessionContext().messages;
}

/**
 * Model access for a stage. In the Host the loop reaches a model only through the Host's own access, so no auth
 * path ever reaches the stage. The stage worker has its own: a stage's `roots.authPath` is its per-attempt binding;
 * with none, Pi's own default location applies, as it did before model access existed.
 */
export function createStageModelAccess(): ModelAccess {
  if (process.env[SF_STAGE_WORKER] !== "1") return createHostModelAccess();
  return createLocalModelAccess({ resolveAuthPath: () => path.join(getAgentDir(), "auth.json") });
}

export class PiAgentAdapter implements StagePort {
  constructor(
    private readonly modelAccess: ModelAccess = createStageModelAccess(),
    private readonly openRouterMaxTokens?: number,
  ) {}

  openStage(input: StageRunInput): StageHandle {
    const timeoutMs = input.timeoutMs;
    const stallTimeoutMs = input.stallTimeoutMs ?? DEFAULT_STALL_SECONDS * 1000;
    const independence = stageIndependencePolicy(input.stage.independence);
    const askWaitChannel = new AskOperatorWaitChannel();
    const sessionFile = resolveStageSessionFile(input);
    const sessionMode: StageSessionMode = input.sessionMode ?? "fresh";

    let sessionManager: SessionManager | undefined;
    let resumeWaiting = false;
    let feedbackResume = false;
    let timeoutResume = false;
    let forceNewSession = sessionMode === "new_session";
    /** Set when a Host restart left this attempt's session with no open tool call. */
    let restartRetry: "last_message" | "tool_call" | "start" | undefined;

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
          // Only an ask_operator call can still get an answer; a reopened attempt closes the rest.
          const closed = sessionMode === "waiting_resume" ? 0 : closeUnanswerableToolCalls(sessionManager);
          if (findOpenToolCall(sessionManager)) {
            resumeWaiting = true;
          } else if (sessionMode === "waiting_resume") {
            throw new StageSessionReconstructError(
              `stage session has no open tool call for resume: ${sessionFile}`,
              { stageId: runtimeStageId(input), sessionFile },
            );
          } else if (closed > 0) {
            restartRetry = "tool_call";
          } else if (messagesBeforeIncompleteTurn(sessionManager.buildSessionContext().messages).length > 0) {
            // The Host stopped mid model turn: retry that turn from the last complete message.
            restartRetry = "last_message";
          } else {
            restartRetry = "start";
            forceNewSession = true;
          }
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
        this.openRouterMaxTokens,
      );
      if (isStageRunResult(prepared)) {
        const { sessionStepFailure: _kind, ...failure } = prepared;
        prepareError = failure;
        return;
      }
      wiring = prepared;
      session = prepared.step.session;
      unsubscribeProgress = attachStageProgress(
        session,
        input.onActivity,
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
      const timer =
        timeoutMs === undefined ? undefined : setTimeout(() => controller.abort(), timeoutMs);
      let stalled = false;
      let watchdog: ReturnType<typeof createStallWatchdog> | undefined;
      let unsubscribeStall: (() => void) | undefined;
      const toolHolds = new Map<string, () => void>();
      let releaseCompaction: (() => void) | undefined;
      let releaseRetry: (() => void) | undefined;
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
        const abortPromise = new Promise<never>((_, reject) => {
          controller.signal.addEventListener("abort", () => {
            void session?.abort();
            reject(new Error(stageTimeoutReason(timeoutMs ?? 0)));
          });
        });
        const stallPromise =
          stallTimeoutMs > 0
            ? new Promise<never>((_, reject) => {
                watchdog = createStallWatchdog({
                  ms: stallTimeoutMs,
                  onStall: () => {
                    stalled = true;
                    void session?.abort();
                    reject(new Error(stageStallReason(stallTimeoutMs)));
                  },
                });
                unsubscribeStall = live.subscribe((event) => {
                  watchdog?.touch();
                  const raw = event as unknown as { type?: string; toolCallId?: string };
                  if (raw.type === "tool_execution_start" && raw.toolCallId && watchdog) {
                    toolHolds.set(raw.toolCallId, watchdog.hold());
                  } else if (raw.type === "tool_execution_end" && raw.toolCallId) {
                    toolHolds.get(raw.toolCallId)?.();
                    toolHolds.delete(raw.toolCallId);
                  } else if (raw.type === "compaction_start" && watchdog && releaseCompaction === undefined) {
                    releaseCompaction = watchdog.hold();
                  } else if (raw.type === "compaction_end") {
                    releaseCompaction?.();
                    releaseCompaction = undefined;
                  } else if (raw.type === "auto_retry_start" && watchdog && releaseRetry === undefined) {
                    releaseRetry = watchdog.hold();
                  } else if (raw.type === "auto_retry_end") {
                    releaseRetry?.();
                    releaseRetry = undefined;
                  }
                });
              })
            : undefined;
        const workPromise = (async () => {
          await work();
          return remindUntilEmitted(turns, capture, {
            emitToolName,
            shouldStop: () => closing || stalled || controller.signal.aborted,
            policy: independence,
          });
        })();
        const outcome = await Promise.race(
          stallPromise === undefined ? [workPromise, abortPromise] : [workPromise, abortPromise, stallPromise],
        );
        const failure =
          outcome.providerError !== undefined ? wiring.step.providerFailure() : undefined;
        return {
          ...resultFromCapture(capture, outcome.providerError, failure, wiring.remapped),
          usage: wiring.usage,
        };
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
        if (timer !== undefined) clearTimeout(timer);
        for (const release of toolHolds.values()) release();
        releaseCompaction?.();
        releaseRetry?.();
        unsubscribeStall?.();
        watchdog?.dispose();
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
          if (restartRetry !== undefined) {
            input.onActivity?.({ event: "turn_retried_after_restart", from: restartRetry });
          }
          if (restartRetry === "last_message" || restartRetry === "tool_call") {
            const messages = messagesBeforeIncompleteTurn(sessionManager!.buildSessionContext().messages);
            session!.agent.state.messages = messages;
            // A complete assistant reply needs no new turn: the emit reminders take it from there.
            if (lastMessageRole(messages) !== "assistant") {
              await session!.agent.continue();
            }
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
          wiring?.killToolProcesses();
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
        await wiring?.step.shutdown();
        wiring?.restoreProvider?.();
      },
    });
  }

  async runStage(input: StageRunInput): Promise<StageRunResult> {
    return runStageViaOpen(this, input);
  }
}

