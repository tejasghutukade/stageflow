/**
 * Claude Agent SDK implementation of StagePort.
 *
 * One turn = one streaming-input `query()` call, spawned as a subprocess by
 * the SDK. The session is sealed the same way Pi's sealed stage session is:
 * a custom (not preset) system prompt with nothing appended, no filesystem
 * settings sources, and a fixed built-in tool allowlist — plus one
 * in-process MCP server (`buildStageflowMcpServer`) carrying
 * `emit_stage_envelope`, `write_stage_artifact`, and (when the stage's
 * `gate_kinds` allow it) `ask_operator`. Permission prompts are bypassed
 * outright: there is no human attached to a stage session to answer them,
 * exactly like Pi's sealed session never surfaces an interactive approval
 * loop either.
 *
 * HITL — "never let it go dangling" (confirmed by spike, see the adapter's
 * plan doc): `ask_operator`'s handler never blocks. It records the prompt
 * and returns an immediate placeholder result; the tool description tells
 * the model to stop, and this adapter calls `query.interrupt()` right after
 * observing that result as a backstop that doesn't depend on the model
 * cooperating. By the time a stage reports `waiting_for_input`, the Claude
 * CLI subprocess has already exited on its own — `close({park: true})` has
 * nothing to flush or kill. The only state that needs to survive a process
 * restart is the small JSON marker in `claudeSession.ts` (session id + the
 * exact prompt), not a session file to repair.
 *
 * Answering resumes the *same* session (`resume: sessionId`, no
 * `forkSession`) with a new user turn stating the operator's answer — the
 * real prior conversation reloads (confirmed by spike), but this is a new
 * turn on that history, not Pi's mid-thought `continue()`. That gap is
 * permanent and documented, not a bug to chase.
 *
 * Explicitly NOT supported yet, rejected up front with a clear reason
 * rather than silently misbehaving: `stage.skill` (Pi's `/skill:`
 * convention has no Claude equivalent wired up yet) and any `stage.model`
 * outside `anthropic/*` (this backend only runs Claude models).
 *
 * Credentials: delegated entirely to the spawned `claude` CLI's own
 * environment/auth (ANTHROPIC_API_KEY or a logged-in session) — the same
 * story as running `claude` by hand.
 */
import path from "node:path";
import {
  query,
  type HookCallback,
  type ModelUsage,
  type Options,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { isAdvancingEnvelope } from "../envelope/check.js";
import type { EmitCapture } from "../tools/emitStageEnvelope.js";
import {
  assertAnswerMatchesPrompt,
  parseAskOperatorAnswer,
  summarizeAnswer,
  type AskOperatorAnswer,
  type AskOperatorPrompt,
} from "../tools/askOperator.js";
import {
  buildStageflowMcpServer,
  EMIT_STAGE_ENVELOPE_TOOL_NAME,
  STAGEFLOW_MCP_SERVER_NAME,
  WRITE_STAGE_ARTIFACT_TOOL_NAME,
  ASK_OPERATOR_TOOL_NAME,
  SANDBOX_BASH_TOOL_NAME,
  SANDBOX_EDIT_TOOL_NAME,
  SANDBOX_READ_TOOL_NAME,
  SANDBOX_WRITE_TOOL_NAME,
  type AskOperatorCapture,
} from "./claudeTools.js";
import { claudeFunctionToolReason, functionCatalogRoot, resolveFunctionTools } from "../functions/toolCall.js";
import { createLocalToolExecutor } from "../toolExecutor/local.js";
import { createClaudeActivityMapper } from "./claudeActivity.js";
import {
  contentLeakedToolCall,
  formatProviderError,
  LEAKED_TOOL_CALL_ERROR,
  MAX_TOTAL_EMIT_REMINDERS,
  reminderLoopShape,
  reminderPromptForPolicy,
  stageIndependencePolicy,
} from "./stageTurnDriver.js";
import { readActivityVerbose } from "./activity.js";
import { readCheckoutAgentsContext } from "./checkoutContext.js";
import { browserNeedsBash, composeStageUserPrompt, stageArtifactNameHint } from "./piAdapter.js";
import { stageBuiltinToolNames } from "../tools/stageToolNames.js";
import { bindableFunctionsFromAttachments } from "../artifacts/bindable.js";
import { appendArtifactPublishPrompt } from "../tools/publishArtifact.js";
import {
  claudeSessionMarkerPath,
  clearClaudeSessionMarker,
  readClaudeSessionMarker,
  writeClaudeSessionMarker,
} from "./claudeSession.js";
import {
  runStageViaOpen,
  runtimeStageId,
  type StagePort,
  type OpaqueAnswer,
  type StageHandle,
  type StageHandleCloseOptions,
  type StageHandleEvent,
  type StageRunInput,
  type StageRunResult,
} from "./port.js";
import {
  composeTimeoutResumePrompt,
  stageTimeoutReason,
} from "./stageTimeout.js";
import { StageMcpError } from "../config/resolveStageMcpServers.js";
import { runWithOwner } from "../owner/context.js";
import { readMcpSecrets } from "../config/mcpHostCatalog.js";
import { mcpUrlServerCredential } from "../config/mcpRedaction.js";
import {
  hostLoginAttemptKey,
  readFrozenHostLoginServers,
} from "../config/hostLoginMcp.js";
import { stageMcpAllowlistRestricts } from "../runtime/stageMcpHost.js";
import { addModelUsage, emptyStageUsage, type StageUsage } from "../types/usage.js";
import { inProcessBrowserEnv, sandboxBrowserEnv } from "../runtime/sandboxContainer.js";

/** Built-in tool allowlist, mirroring Pi's sealed-session base set (read/bash/write/edit). */
const CLAUDE_BUILTIN_TOOLS = [
  ["read", "Read", SANDBOX_READ_TOOL_NAME],
  ["write", "Write", SANDBOX_WRITE_TOOL_NAME],
  ["edit", "Edit", SANDBOX_EDIT_TOOL_NAME],
  ["bash", "Bash", SANDBOX_BASH_TOOL_NAME],
] as const;

/** What the Claude backend calls the built-in tools; the search tools keep their names. */
const CLAUDE_TOOL_DISPLAY_NAMES = { read: "Read", write: "Write", edit: "Edit", bash: "Bash" } as const;

function claudeBuiltins(input: StageRunInput) {
  const allowed = stageBuiltinToolNames(input.builtinTools);
  return CLAUDE_BUILTIN_TOOLS.filter(([name]) => allowed.includes(name));
}

/**
 * The SDK runs Read and Edit itself, so a path with no file is answered before the call: an artifact's bare name is
 * denied with the hint that names the artifact tool.
 */
function artifactNameHooks(input: StageRunInput): Pick<Options, "hooks"> {
  const names = claudeBuiltins(input).map(([, sdkName]) => sdkName as string);
  const matched = ["Read", "Edit"].filter((name) => names.includes(name));
  if (matched.length === 0 || input.roots.containerName !== undefined) return {};
  const hint = stageArtifactNameHint(input, WRITE_STAGE_ARTIFACT_TOOL_NAME);
  const executor = createLocalToolExecutor({
    workspace: { owner: input.owner, id: input.roots.runWorkspaceDir, root: input.roots.cwd },
  });
  const exists = (file: string) =>
    executor.access(path.resolve(input.roots.cwd, file)).then(
      () => true,
      () => false,
    );
  const check: HookCallback = async (hookInput) => {
    if (hookInput.hook_event_name !== "PreToolUse") return {};
    const requested = (hookInput.tool_input as { file_path?: unknown } | undefined)?.file_path;
    if (typeof requested !== "string" || (await exists(requested))) return {};
    const reason = await hint(requested);
    if (reason === undefined) return {};
    return {
      hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason },
    };
  };
  return { hooks: { PreToolUse: [{ matcher: matched.join("|"), hooks: [check] }] } };
}

type Preflight = { ok: true; model: string } | { ok: false; reason: string };

function resolveClaudeModel(stageModel: string): Preflight {
  const slash = stageModel.indexOf("/");
  if (slash < 0) {
    return {
      ok: false,
      reason: `stage.model "${stageModel}" must be "anthropic/<model>" to run on the claude agent backend`,
    };
  }
  const provider = stageModel.slice(0, slash);
  const model = stageModel.slice(slash + 1);
  if (provider !== "anthropic" || model.length === 0) {
    return {
      ok: false,
      reason: `stage.model "${stageModel}" is not an anthropic model; the claude agent backend only runs anthropic/* models`,
    };
  }
  return { ok: true, model };
}

export const OAUTH_BACKEND_UNSUPPORTED = "oauth_backend_unsupported";

/** A server's credential is removed from its tool results on the pi backend only, so this one takes none. */
async function credentialedServerRefusal(input: StageRunInput): Promise<string | undefined> {
  const servers = Object.entries(input.resolvedMcpServers ?? {}).filter(([, entry]) => typeof entry.url === "string");
  if (servers.length === 0) return undefined;
  const stored = Object.values(await runWithOwner(input.owner, () => readMcpSecrets()));
  for (const [name, entry] of servers) {
    const carried = mcpUrlServerCredential(entry, stored);
    if (carried !== undefined) {
      return `MCP server "${name}" carries a credential (${carried}), which the claude agent backend cannot remove from tool results; run this stage on the pi backend, or use a server that needs no credential`;
    }
  }
  return undefined;
}

async function preflight(input: StageRunInput): Promise<Preflight> {
  const hostLogin = readFrozenHostLoginServers(
    hostLoginAttemptKey({
      runId: input.runId,
      stageId: runtimeStageId(input),
      attempt: input.roots.attempt,
    }),
  );
  if (hostLogin.length > 0) {
    return { ok: false, reason: OAUTH_BACKEND_UNSUPPORTED };
  }
  if (
    stageMcpAllowlistRestricts(input.stage) &&
    Object.keys(input.resolvedMcpServers ?? {}).length > 0
  ) {
    return { ok: false, reason: "mcp_tool_allowlist_unsupported" };
  }
  const credentialed = await credentialedServerRefusal(input);
  if (credentialed !== undefined) {
    return { ok: false, reason: credentialed };
  }
  const attachments = input.stage.tools?.functions ?? [];
  if (attachments.length > 0) {
    const projectRoot = functionCatalogRoot(input);
    const resolved = await resolveFunctionTools({ projectRoot, attachments });
    const name = resolved.ok ? (resolved.tools[0]?.name ?? attachments[0]!.id) : attachments[0]!.id;
    return { ok: false, reason: claudeFunctionToolReason(name) };
  }
  if (input.stage.skill !== undefined) {
    return {
      ok: false,
      reason: `stage declares skill "${input.stage.skill}"; the claude agent backend does not support skills yet`,
    };
  }
  const browserRefusal = browserNeedsBash(input);
  if (browserRefusal !== undefined) {
    return { ok: false, reason: browserRefusal };
  }
  if (input.stage.channels?.length) {
    return {
      ok: false,
      reason: "stage declares channels; the claude agent backend does not provide send_message yet, so the stage would run without it",
    };
  }
  if (input.stage.memories?.length) {
    return {
      ok: false,
      reason: "stage pipeline declares memories; the claude agent backend does not provide read_memory, replace_memory, add_memory_card, update_memory_card, read_memory_card, and search_memory_cards yet, so the stage would run without them",
    };
  }
  return resolveClaudeModel(input.stage.model);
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
    return { ok: false, reason: "status: failure", envelope: capture.envelope };
  }
  return { ok: true, envelope: capture.envelope };
}

function failedPassedMcpConnect(
  resolved: StageRunInput["resolvedMcpServers"],
  listed: ReadonlyArray<{ name: string; status: string; error?: string }>,
): StageMcpError | undefined {
  const names = Object.keys(resolved ?? {});
  if (names.length === 0) return undefined;
  const byName = new Map(listed.map((entry) => [entry.name, entry]));
  for (const name of names) {
    const entry = byName.get(name);
    if (entry?.status === "connected") continue;
    const statusOrError = entry?.error ?? entry?.status ?? "missing";
    return new StageMcpError(
      `MCP server "${name}" failed to connect (status: ${statusOrError})`,
      "connect_failed",
    );
  }
  return undefined;
}

/**
 * Provider error carried by a query() `result` message: an API error on a "success" result
 * (`is_error` with the error text in `result`) or an error subtype with `errors`.
 */
export function claudeResultError(message: {
  subtype?: unknown;
  is_error?: unknown;
  result?: unknown;
  errors?: unknown;
  api_error_status?: unknown;
}): string | undefined {
  if (message.subtype === "success") {
    if (message.is_error !== true) return undefined;
    const status = typeof message.api_error_status === "number" ? ` (HTTP ${message.api_error_status})` : "";
    return formatProviderError(`${typeof message.result === "string" ? message.result : ""}${status}`);
  }
  const errors = Array.isArray(message.errors) ? message.errors.filter((e) => typeof e === "string") : [];
  return formatProviderError(errors.length > 0 ? errors.join("; ") : String(message.subtype ?? "error"));
}

type ClaudeTurnOutcome =
  | { kind: "waiting"; sessionId: string; request: AskOperatorPrompt }
  | {
      kind: "completed";
      result: StageRunResult;
      /** True when this turn made a real tool call. Persistent reminders reset the quiet count on one. */
      usedTool?: boolean;
      /** True when this turn wrote a tool call out as plain text. */
      leakedToolCall?: boolean;
      /** The turn ended on its own with no envelope: a reminder turn may resume this session. */
      remind?: { sessionId: string; rejectedEmit?: string };
    };

/** Merge one query() call's per-model totals (this call's own turns only) into the stage-level accumulator. */
function mergeClaudeModelUsage(usage: StageUsage, modelUsage: Record<string, ModelUsage> | undefined): void {
  if (!modelUsage) return;
  for (const [key, entry] of Object.entries(modelUsage)) {
    addModelUsage(usage, entry.canonicalModel ?? key, {
      inputTokens: entry.inputTokens,
      outputTokens: entry.outputTokens,
      cacheReadInputTokens: entry.cacheReadInputTokens,
      cacheCreationInputTokens: entry.cacheCreationInputTokens,
      costUsd: entry.costUSD,
    });
  }
}

const TRAILING_RESULT_WAIT_MS = 2000;

/**
 * emit_stage_envelope's tool_result lands on a "user" message, which the
 * caller interrupts and breaks on immediately (never-let-it-go-dangling) —
 * well before the SDK's own "result" message (the one carrying cost/token
 * totals) would naturally arrive. There can be more than one trailing frame
 * after the interrupted tool-result (observed: another "user" frame before
 * "result"), so this drains messages in a loop, bounded by one overall time
 * budget rather than a single peek. By the docstring above, `interrupt()`
 * resolving means the CLI subprocess has already exited, so its trailing
 * frames are normally already queued or arrive within milliseconds — this
 * claims them without risking a real hang.
 */
async function drainTrailingResultUsage(
  stream: AsyncGenerator<unknown, void>,
  usage: StageUsage,
): Promise<void> {
  const debug = readActivityVerbose();
  const deadline = Date.now() + TRAILING_RESULT_WAIT_MS;
  try {
    while (Date.now() < deadline) {
      const next = await Promise.race([
        stream.next(),
        new Promise<{ done: true; value: undefined }>((resolve) =>
          setTimeout(() => resolve({ done: true, value: undefined }), deadline - Date.now()),
        ),
      ]);
      if (debug) {
        console.error(
          `[claudeAdapter] drainTrailingResultUsage: done=${next.done} type=${
            !next.done ? (next.value as { type?: string })?.type : "n/a"
          }`,
        );
      }
      if (next.done) return;
      const message = next.value as { type?: string; modelUsage?: Record<string, ModelUsage> };
      if (message.type === "result") {
        if (debug) {
          console.error(
            `[claudeAdapter] drainTrailingResultUsage: modelUsage=${JSON.stringify(message.modelUsage)}`,
          );
        }
        mergeClaudeModelUsage(usage, message.modelUsage);
        return;
      }
      // not "result" yet (e.g. another "user"/"system" frame) — keep draining within the budget
    }
  } catch (err) {
    if (debug) {
      console.error(
        `[claudeAdapter] drainTrailingResultUsage: threw ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    // best-effort; a natural stop may already have ended the turn
  }
}

async function* singleUserMessage(text: string): AsyncGenerator<SDKUserMessage> {
  yield {
    type: "user",
    message: { role: "user", content: text },
    parent_tool_use_id: null,
  };
}

/** One `query()` call — either the stage's initial turn or a resume turn. */
async function runTurn(
  input: StageRunInput,
  model: string,
  markerPath: string,
  promptText: string,
  resumeSessionId: string | undefined,
  usage: StageUsage,
): Promise<ClaudeTurnOutcome> {
  const timeoutMs = input.timeoutMs;
  const controller = new AbortController();
  const timer =
    timeoutMs === undefined ? undefined : setTimeout(() => controller.abort(), timeoutMs);
  const activityMapper = createClaudeActivityMapper();
  const emitCapture: EmitCapture = {};
  const askCapture: AskOperatorCapture = {};

  const gateKinds = input.stage.gate_kinds;
  const hitlAllowed = Array.isArray(gateKinds) && gateKinds.length > 0;

  input.onActivity?.({ event: "agent_start" });
  input.onActivity?.({ event: "turn_start" });

  let sessionId = resumeSessionId;
  let providerError: string | undefined;
  let usedTool = false;
  let leakedToolCall = false;

  const containerName = input.roots.containerName;

  try {
    const mcpServer = buildStageflowMcpServer({
      capture: emitCapture,
      payloadSchema: input.stage.payload_schema,
      forkEmitContext: input.forkEmitContext,
      cloneEmitContext: input.cloneEmitContext,
      preEmitCheckOptions: {
        checks: input.stage.pre_emit_checks,
        readQaTrail: input.readQaTrail,
        artifactPresence: {
          runWorkspaceDir: input.roots.runWorkspaceDir,
          stageId: runtimeStageId(input),
          attempt: input.roots.attempt ?? 1,
        },
        ...(input.stage.artifacts?.expect !== undefined
          ? {
              expectedArtifactIds: input.stage.artifacts.expect,
              readPublishedArtifactIds: input.publishedArtifactIds,
            }
          : {}),
      },
      feedbackLoopEmitContext: input.feedbackLoopEmitContext,
      writeStageArtifact: {
        runWorkspaceDir: input.roots.runWorkspaceDir,
        stageId: runtimeStageId(input),
        attempt: input.roots.attempt ?? 1,
      },
      ...(hitlAllowed
        ? {
            askOperator: {
              capture: askCapture,
              allowedKinds: gateKinds,
            },
          }
        : {}),
      ...(input.stage.artifacts?.publish === true && input.publishArtifact !== undefined
        ? {
            publishArtifact: {
              owner: input.owner,
              runWorkspaceDir: input.roots.runWorkspaceDir,
              stageId: runtimeStageId(input),
              attempt: input.roots.attempt ?? 1,
              publish: input.publishArtifact,
            },
          }
        : {}),
      ...(input.builtinTools !== undefined ? { builtinTools: input.builtinTools } : {}),
      ...(containerName !== undefined
        ? {
            sandboxBash: {
              missingFileHint: stageArtifactNameHint(input, WRITE_STAGE_ARTIFACT_TOOL_NAME),
              owner: input.owner,
              containerName,
              dockerBin: input.roots.containerDockerBin,
              ...(sandboxBrowserEnv({ ...process.env, ...input.browserEnv }) !== undefined ? { shellEnv: sandboxBrowserEnv({ ...process.env, ...input.browserEnv })! } : {}),
              ...(input.roots.readonlyDir !== undefined
                ? { readonlyDir: input.roots.readonlyDir }
                : {}),
            },
          }
        : { workspaceSearch: { cwd: input.roots.cwd } }),
    });

    const passedServers = Object.fromEntries(
      Object.entries(input.resolvedMcpServers ?? {}).map(([name, config]) => [
        name,
        { ...config, alwaysLoad: true },
      ]),
    );

    const stream = query({
      prompt: singleUserMessage(promptText),
      options: {
        abortController: controller,
        cwd: input.roots.cwd,
        model,
        systemPrompt: {
          type: "custom",
          prompt: appendArtifactPublishPrompt(
            input.stage.system_prompt,
            input.stage.artifacts?.expect,
            input.stage.artifacts?.publish === true,
            input.stage.artifacts?.publish === true
              ? bindableFunctionsFromAttachments(functionCatalogRoot(input), input.stage.tools?.functions ?? [])
              : undefined,
          ),
        },
        settingSources: [],
        settings: { autoCompactEnabled: true },
        tools: claudeBuiltins(input).map(([, sdkName]) => sdkName),
        ...artifactNameHooks(input),
        mcpServers: { [STAGEFLOW_MCP_SERVER_NAME]: mcpServer, ...passedServers },
        permissionMode: "bypassPermissions",
        allowDangerouslySkipPermissions: true,
        persistSession: true,
        strictMcpConfig: true,
        ...(resumeSessionId !== undefined ? { resume: resumeSessionId } : {}),
        ...(containerName === undefined && inProcessBrowserEnv(input.browserEnv) !== undefined
          ? { env: { ...process.env, ...input.browserEnv } }
          : {}),
        ...(containerName !== undefined
          ? {
              toolAliases: Object.fromEntries(
                claudeBuiltins(input).map(([, sdkName, sandboxName]) => [sdkName, sandboxName]),
              ),
            }
          : {}),
      },
    });

    for await (const message of stream) {
      if (assistantMessageUsedTool(message)) usedTool = true;
      if (message.type === "assistant") {
        const content = (message.message as { content?: unknown } | undefined)?.content;
        if (contentLeakedToolCall(content)) leakedToolCall = true;
      }
      for (const event of activityMapper.map(message)) {
        input.onActivity?.(event);
      }

      if (message.type === "system" && message.subtype === "init") {
        sessionId = message.session_id;
        await writeClaudeSessionMarker(markerPath, { sessionId: message.session_id });
        const connectError = failedPassedMcpConnect(input.resolvedMcpServers, message.mcp_servers);
        if (connectError) {
          try {
            await stream.interrupt();
          } catch {
            // best-effort backstop; a natural stop may have already ended the turn
          }
          return { kind: "completed", result: { ok: false, reason: connectError.message } };
        }
      }

      if (
        message.type === "user" &&
        (emitCapture.envelope !== undefined || askCapture.prompt !== undefined)
      ) {
        if (readActivityVerbose()) {
          console.error(`[claudeAdapter] interrupting on user tool-result frame`);
        }
        try {
          await stream.interrupt();
        } catch {
          // best-effort backstop; a natural stop may have already ended the turn
        }
        await drainTrailingResultUsage(stream, usage);
        break;
      }

      if (message.type === "result") {
        if (readActivityVerbose()) {
          console.error(
            `[claudeAdapter] main loop saw result: modelUsage=${JSON.stringify(
              (message as { modelUsage?: unknown }).modelUsage,
            )}`,
          );
        }
        mergeClaudeModelUsage(usage, message.modelUsage);
        providerError = claudeResultError(message);
        break;
      }
    }

    if (askCapture.prompt !== undefined) {
      const resolvedSessionId = sessionId;
      if (resolvedSessionId === undefined) {
        return {
          kind: "completed",
          result: { ok: false, reason: "ask_operator called but no session_id was observed", usage },
        };
      }
      await writeClaudeSessionMarker(markerPath, {
        sessionId: resolvedSessionId,
        prompt: askCapture.prompt,
        usage,
      });
      return { kind: "waiting", sessionId: resolvedSessionId, request: askCapture.prompt };
    }

    await clearClaudeSessionMarker(markerPath);
    const remind =
      emitCapture.envelope === undefined && providerError === undefined && sessionId !== undefined
        ? { sessionId, ...(emitCapture.error !== undefined ? { rejectedEmit: emitCapture.error } : {}) }
        : undefined;
    return {
      kind: "completed",
      result: { ...resultFromCapture(emitCapture, providerError), usage },
      usedTool,
      leakedToolCall,
      ...(remind !== undefined ? { remind } : {}),
    };
  } catch (err) {
    if (askCapture.prompt !== undefined && sessionId !== undefined) {
      await writeClaudeSessionMarker(markerPath, { sessionId, prompt: askCapture.prompt, usage });
      return { kind: "waiting", sessionId, request: askCapture.prompt };
    }
    if (emitCapture.envelope && isAdvancingEnvelope(emitCapture.envelope)) {
      await clearClaudeSessionMarker(markerPath);
      return { kind: "completed", result: { ok: true, envelope: emitCapture.envelope, usage } };
    }
    if (controller.signal.aborted && sessionId !== undefined) {
      await writeClaudeSessionMarker(markerPath, { sessionId, usage });
      return {
        kind: "completed",
        result: {
          ok: false,
          reason: stageTimeoutReason(timeoutMs ?? 0),
          envelope: emitCapture.envelope,
          usage,
        },
      };
    }
    if (controller.signal.aborted) {
      return {
        kind: "completed",
        result: {
          ok: false,
          reason: stageTimeoutReason(timeoutMs ?? 0),
          envelope: emitCapture.envelope,
          usage,
        },
      };
    }
    return {
      kind: "completed",
      result: {
        ok: false,
        reason: err instanceof Error ? err.message : String(err),
        envelope: emitCapture.envelope,
        usage,
      },
    };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    input.onActivity?.({ event: "agent_end" });
  }
}

function resumePromptText(answer: AskOperatorAnswer): string {
  return [
    summarizeAnswer(answer),
    "",
    `Continue the stage. Call ${EMIT_STAGE_ENVELOPE_TOOL_NAME} when finished, or ${ASK_OPERATOR_TOOL_NAME} again if you need to ask something else.`,
  ].join("\n");
}

function assistantMessageUsedTool(message: unknown): boolean {
  if (message === null || typeof message !== "object") return false;
  const record = message as { type?: unknown; message?: unknown };
  if (record.type !== "assistant" || record.message === null || typeof record.message !== "object") return false;
  const content = (record.message as { content?: unknown }).content;
  if (!Array.isArray(content)) return false;
  return content.some(
    (block) => block !== null && typeof block === "object" && (block as { type?: unknown }).type === "tool_use",
  );
}

export class ClaudeAgentAdapter implements StagePort {
  openStage(input: StageRunInput): StageHandle {
    const stageId = runtimeStageId(input);
    const independence = stageIndependencePolicy(input.stage.independence);
    const reminders = reminderLoopShape(independence, "claude");
    const markerPath = claudeSessionMarkerPath(input);

    let closed = false;
    let bootstrapped = false;
    let waiting: { sessionId: string; prompt: AskOperatorPrompt } | undefined;
    let pendingAnswer: OpaqueAnswer | undefined;
    const usage: StageUsage = emptyStageUsage();

    /**
     * A turn that ends without an envelope resumes the same session. How many times, and what
     * the reminder says, come from the attempt's independence policy. A reminder may park on
     * ask_operator; a closed handle stops the loop.
     */
    const withEmitReminders = async (
      first: ClaudeTurnOutcome,
      model: string,
    ): Promise<ClaudeTurnOutcome> => {
      let outcome = first;
      let sent = 0;
      let withoutProgress = 0;
      for (;;) {
        if (closed || outcome.kind !== "completed" || outcome.remind === undefined) break;
        if (withoutProgress >= reminders.quietLimit || sent >= MAX_TOTAL_EMIT_REMINDERS) {
          if (outcome.leakedToolCall) {
            return {
              kind: "completed",
              result: {
                ...outcome.result,
                ok: false,
                reason: `provider error: ${LEAKED_TOOL_CALL_ERROR}`,
              },
            };
          }
          break;
        }
        sent++;
        withoutProgress++;
        const reminder = reminderPromptForPolicy(
          independence,
          EMIT_STAGE_ENVELOPE_TOOL_NAME,
          withoutProgress,
          reminders.quietLimit,
          outcome.remind.rejectedEmit,
          outcome.leakedToolCall === true,
        );
        // The Claude activity mapper does not echo prompts; show the reminder like Pi does.
        input.onActivity?.({ event: "message", role: "user", text: reminder });
        outcome = await runTurn(input, model, markerPath, reminder, outcome.remind.sessionId, usage);
        if (reminders.resetOnToolUse && outcome.kind === "completed" && outcome.usedTool) {
          withoutProgress = 0;
        }
      }
      return outcome;
    };

    const applyOutcome = (outcome: ClaudeTurnOutcome): StageHandleEvent => {
      if (outcome.kind === "waiting") {
        waiting = { sessionId: outcome.sessionId, prompt: outcome.request };
        pendingAnswer = undefined;
        return { status: "waiting_for_input", request: outcome.request };
      }
      waiting = undefined;
      return { status: "completed", result: outcome.result };
    };

    return {
      stageId,
      async next(): Promise<StageHandleEvent> {
        if (closed) {
          return { status: "completed", result: { ok: false, reason: "stage handle closed" } };
        }

        if (!bootstrapped) {
          bootstrapped = true;
          const marker = await readClaudeSessionMarker(markerPath);
          if (marker?.prompt !== undefined) {
            waiting = { sessionId: marker.sessionId, prompt: marker.prompt };
          }
          if (marker?.usage) {
            for (const [model, breakdown] of Object.entries(marker.usage.models)) {
              addModelUsage(usage, model, breakdown);
            }
          }
        }

        if (waiting) {
          if (pendingAnswer === undefined) {
            return { status: "waiting_for_input", request: waiting.prompt };
          }
          const rawAnswer = pendingAnswer;
          pendingAnswer = undefined;
          const prompt = waiting.prompt;
          const sessionId = waiting.sessionId;

          let parsedAnswer: AskOperatorAnswer;
          try {
            parsedAnswer = parseAskOperatorAnswer(rawAnswer, { enforceSizeLimit: false });
            assertAnswerMatchesPrompt(prompt, parsedAnswer);
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            waiting = undefined;
            await clearClaudeSessionMarker(markerPath);
            return { status: "completed", result: { ok: false, reason: `invalid operator answer: ${message}` } };
          }

          const pre = await preflight(input);
          if (!pre.ok) {
            waiting = undefined;
            await clearClaudeSessionMarker(markerPath);
            return { status: "completed", result: { ok: false, reason: pre.reason } };
          }
          const outcome = await runTurn(
            input,
            pre.model,
            markerPath,
            resumePromptText(parsedAnswer),
            sessionId,
            usage,
          );
          return applyOutcome(await withEmitReminders(outcome, pre.model));
        }

        const pre = await preflight(input);
        if (!pre.ok) {
          return { status: "completed", result: { ok: false, reason: pre.reason } };
        }
        if (input.sessionMode === "timeout_resume") {
          const marker = await readClaudeSessionMarker(markerPath);
          if (marker?.sessionId === undefined) {
            return {
              status: "completed",
              result: {
                ok: false,
                reason: "missing Claude session to resume; use retry to start a new attempt",
              },
            };
          }
          const outcome = await runTurn(
            input,
            pre.model,
            markerPath,
            composeTimeoutResumePrompt(),
            marker.sessionId,
            usage,
          );
          return applyOutcome(await withEmitReminders(outcome, pre.model));
        }
        const checkoutContext = await readCheckoutAgentsContext(input);
        const assignment = composeStageUserPrompt(
          input,
          EMIT_STAGE_ENVELOPE_TOOL_NAME,
          undefined,
          WRITE_STAGE_ARTIFACT_TOOL_NAME,
          CLAUDE_TOOL_DISPLAY_NAMES,
        );
        const outcome = await runTurn(
          input,
          pre.model,
          markerPath,
          checkoutContext === undefined ? assignment : `${checkoutContext}\n\n${assignment}`,
          undefined,
          usage,
        );
        return applyOutcome(await withEmitReminders(outcome, pre.model));
      },
      deliverAnswer(answer: OpaqueAnswer) {
        pendingAnswer = answer;
      },
      async close(closeOptions?: StageHandleCloseOptions) {
        closed = true;
        if (closeOptions?.park) {
          // Nothing to flush or kill — by the time a turn reports "waiting",
          // its Claude CLI subprocess has already exited on its own and the
          // marker file is already durably written.
          return;
        }
      },
    };
  }

  async runStage(input: StageRunInput): Promise<StageRunResult> {
    return runStageViaOpen(this, input);
  }
}
