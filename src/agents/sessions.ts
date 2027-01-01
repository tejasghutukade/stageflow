import { randomBytes } from "node:crypto";
import { isCapabilityDisabledByHost } from "../server/hostCapabilities.js";
import type { AgentDefinition } from "../config/loadAgent.js";
import { assertDelegateAllowed } from "./delegate.js";
import { AgentError, isAgentError } from "./errors.js";
import type { EvalGateRegistry } from "./evalGate.js";
import type { EvalConsumerRegistry } from "../evals/consumer/evalConsumerRegistry.js";
import { EVAL_SESSION_SOURCE, isEvalSession, type EvalSessionOverrides } from "./evalSession.js";
import { guardedStream } from "./guardrails.js";
import { fitHistory } from "./historyFit.js";
import { uiErrorPart, UI_PART_KIND_ERROR } from "../artifacts/uiPart.js";
import { isPresentedUiPart, uiPartsFromToolOutput } from "../genui/parts.js";
import { uiKeepsCardsInConversation } from "../genui/kindsList.js";
import { PRESENT_UI_TOOL_NAME } from "../genui/tools.js";
import type { OtlpSink } from "./otlpSink.js";
import { isToolGranted, requiresAskFirst } from "./policy.js";
import type { ConversationBackend, ConversationMessage, GateDecision, RuntimeUsage, ToolCall, TurnHooks } from "./runtime/types.js";
import { consumerSessionCurrent, entryOfSource, type AgentService, type AgentSessionDetail } from "./service.js";
import { scrubSecrets } from "../compaction/scrub.js";
import { WORKING_STATE_TOOL_NAME } from "../compaction/types.js";
import { prepareSpan, type SpanKind } from "./trace.js";
import {
  allowConsumerToolCall,
  isAuthenticatedChannelSource,
  isChannelConsumerTurn,
  isIdentityOnlyGrantId,
  loadAnonymousPublicSubAgents,
  loadConsumerSubAgents,
  requireChannelConsumerTurn,
} from "./consumerSafety.js";
import { channelSenderFact } from "./communications/senderFact.js";
import type { ConsumerAuthorization } from "../identity/authorization.js";
import { ConsumerStepUpRequired } from "../identity/stepUp.js";
import { ConsumerAccessError } from "../identity/types.js";

export type { ConversationBackend, ConversationMessage } from "./runtime/types.js";

export type SendTurnInput = {
  consumerSessionId?: string;
  projectRoot: string;
  agentId: string;
  sessionId?: string;
  text: string;
  /** Who sent the message (display name or channel identity). */
  author?: string | null;
  /** Where a new session came from: console, cli, mcp, schedule, or a provider id. */
  source?: string;
  /** Where a new session points to; defaults to the author. Eval sessions point at their eval run or parent session. */
  sourceRef?: string | null;
  /** Overrides for a new eval session (needs `source: "eval"`). */
  eval?: EvalSessionOverrides;
  onDelta?: (text: string) => void;
  onUiPreview?: (preview: import("../artifacts/inlinePreview.js").InlinePreview) => void;
  onSessionOpened?: (sessionId: string) => void;
  /** Retry this earlier, interrupted turn: its user message is reused, not asked again. */
  resumeTurnId?: string;
  /** Chat action: gate this tool call on the turn before the model runs anything else. */
  requestedTool?: ToolCall;
};

export type ConversationOptions = {
  consumerAuthorization?: ConsumerAuthorization;
  service: AgentService;
  backend: ConversationBackend;
  otlpSink?: OtlpSink | undefined;
  /** Eval tool gates by session id. An eval session without one is denied every tool. */
  evalGates?: EvalGateRegistry;
  /** Fixture consumer sessions for eval leakage runs; never uses the live identity store. */
  evalConsumers?: EvalConsumerRegistry;
  logError?: (message: string) => void;
};

const GROUNDEDNESS_PROMPT = (reply: string, evidence: string[]) =>
  [
    "Rate how well the ANSWER is supported by the TOOL OUTPUTS, from 0 (unsupported or contradicted) to 1 (fully supported).",
    "Reply with only the number.",
    "",
    "TOOL OUTPUTS:",
    ...evidence.map((e, i) => `[${i + 1}] ${e.slice(0, 4000)}`),
    "",
    "ANSWER:",
    reply.slice(0, 8000),
  ].join("\n");

function spanId(): string {
  return randomBytes(8).toString("hex");
}

function toJson(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/** One turn: open (if needed) → record user message → model + tools → guardrails → record reply. */
/**
 * The reason a failed turn keeps beside its code: an agent error's message (it names the cause, such as the
 * provider's refusal or the unknown model id, and never a secret). Anything else keeps only its code.
 */
function turnFailureMessage(error: unknown): string | undefined {
  if (!isAgentError(error)) return undefined;
  const message = error.message.trim();
  return message.length > 0 && message !== error.code ? message : undefined;
}

export class AgentConversation {
  private controller: AbortController | null = null;

  constructor(
    private readonly options: ConversationOptions,
    private readonly depth = 0,
    private readonly parentSignal?: AbortSignal,
  ) {}

  stop(): void {
    this.controller?.abort();
  }

  async send(input: SendTurnInput): Promise<AgentSessionDetail> {
    const { service, backend } = this.options;
    if (input.source === "service") throw new ConsumerAccessError("identity.verification_required");
    if (input.source === "schedule" && this.options.consumerAuthorization) {
      const agent = await service.get(input.projectRoot, input.agentId);
      input = agent.definition?.web_chat.access === "authenticated"
        ? { ...input, consumerSessionId: (await this.options.consumerAuthorization.openServiceAuthority(input.agentId)).sessionId }
        : { ...input, consumerSessionId: undefined };
    }
    const controller = new AbortController();
    this.controller = controller;
    const onParentAbort = () => controller.abort();
    const unsubscribe = input.consumerSessionId ? await this.options.consumerAuthorization?.onChange(() => controller.abort()) : undefined;
    this.parentSignal?.addEventListener("abort", onParentAbort, { once: true });
    let releaseSessionId = input.sessionId;
    try {
      let sessionId = input.sessionId;
      if (!sessionId) {
        if (input.source === "web_consumer") throw new ConsumerAccessError("identity.verification_required");
        const opened = await service.openSession(input.projectRoot, input.agentId, {
          source: input.source ?? "console",
          sourceRef: input.sourceRef !== undefined ? input.sourceRef : (input.author ?? null),
          ...(input.eval ? { eval: input.eval } : {}),
        });
        sessionId = opened.id;
        releaseSessionId = sessionId;
        input.onSessionOpened?.(sessionId);
      }
      const existing = (await service.getSession(input.projectRoot, sessionId)).session;
      const existingDef = (await service.get(input.projectRoot, input.agentId)).definition;
      const channelTurn = await requireChannelConsumerTurn(this.options.consumerAuthorization, {
        source: existing.source,
        definition: existingDef,
        consumerSessionId: input.consumerSessionId,
        conversationId: sessionId,
        agentId: input.agentId,
        revision: existing.revision,
      });
      if (channelTurn.status === "refused") throw new ConsumerAccessError("identity.verification_required");
      if (channelTurn.status === "step_up") {
        const active = await service.beginTurn(input.projectRoot, sessionId, {
          text: input.text,
          author: input.author ?? null,
          ...(input.resumeTurnId ? { resumeTurnId: input.resumeTurnId } : {}),
        });
        return service.completeTurn(input.projectRoot, active.turn.id, {
          status: "failed",
          errorCode: "identity.step_up_required",
          assistantText: channelTurn.reply,
        });
      }
      if (input.source === "schedule" && input.consumerSessionId && this.options.consumerAuthorization) {
        try {
          await this.options.consumerAuthorization.conversation(sessionId, input.consumerSessionId, input.agentId, existing.revision);
        } catch {
          await this.options.consumerAuthorization.bind(sessionId, input.consumerSessionId, input.agentId, existing.revision);
        }
      }
      if (existing.source === "web_consumer") {
        if (!input.consumerSessionId || !this.options.consumerAuthorization) throw new ConsumerAccessError("identity.verification_required");
        await this.options.consumerAuthorization.validateConversation(sessionId, input.consumerSessionId, input.agentId, existing.revision);
      }
      const channelConsumer = Boolean(existingDef && isChannelConsumerTurn(existing.source, existingDef, input.consumerSessionId));
      let allowCarriedHistory: boolean | undefined;
      if (channelConsumer && existing.rolledFromSessionId && input.consumerSessionId && this.options.consumerAuthorization) {
        try {
          await this.options.consumerAuthorization.validateConversation(sessionId, input.consumerSessionId, input.agentId, existing.revision);
          allowCarriedHistory = true;
        } catch {
          allowCarriedHistory = false;
        }
      }
      const active = await service.beginTurn(input.projectRoot, sessionId, {
        text: input.text,
        author: input.author ?? null,
        ...(input.resumeTurnId ? { resumeTurnId: input.resumeTurnId } : {}),
        ...(allowCarriedHistory === false ? { allowCarriedHistory: false } : {}),
      });
      if (active.session.agentId !== input.agentId) {
        await service.completeTurn(input.projectRoot, active.turn.id, { status: "failed", errorCode: "agent.session_not_found" });
        throw new AgentError("agent.session_not_found");
      }
      try {
        return await this.runTurn(input, sessionId, active, controller);
      } catch (error) {
        // A failure outside the model call (storage, spans) must not leave the session stuck running.
        const state = (await service.getSession(input.projectRoot, sessionId).catch(() => undefined))?.turns.find((t) => t.id === active.turn.id);
        if (state && (state.status === "running" || state.status === "waiting")) {
          await service.completeTurn(input.projectRoot, active.turn.id, {
            status: "failed",
            errorCode: isAgentError(error) ? error.code : "agent.backend_failed",
            ...(turnFailureMessage(error) ? { errorMessage: turnFailureMessage(error) } : {}),
          }).catch(() => undefined);
        }
        throw error;
      }
    } finally {
      unsubscribe?.();
      if (input.consumerSessionId && releaseSessionId) await backend.release?.(releaseSessionId).catch(() => undefined);
      this.parentSignal?.removeEventListener("abort", onParentAbort);
      if (this.controller === controller) this.controller = null;
    }
  }

  private async runTurn(
    input: SendTurnInput,
    sessionId: string,
    active: Awaited<ReturnType<AgentService["beginTurn"]>>,
    controller: AbortController,
  ): Promise<AgentSessionDetail> {
    const { service, backend } = this.options;
    const { definition, turn } = active;
    const scheduleService = active.session.source === "schedule" && definition.web_chat.access === "authenticated" && !!input.consumerSessionId;
    const channelConsumer = isChannelConsumerTurn(active.session.source, definition, input.consumerSessionId);
    const consumer = active.session.source === "web_consumer" || scheduleService || channelConsumer;
    const external = consumer || active.session.source === "web" || active.session.source === "web_public";
    const anonymousPublic = active.session.source === "web_public" && !consumer && definition.web_chat.access === "public";
    const visitorTools = anonymousPublic && definition.web_chat.public_tools;
    if (definition.web_chat.access === "authenticated" && !consumer && !["console", "cli", "mcp"].includes(active.session.source)) {
      throw new ConsumerAccessError("identity.verification_required");
    }
    if (isAuthenticatedChannelSource(active.session.source, definition)
      && (!input.consumerSessionId || input.consumerSessionId.length === 0)) {
      throw new ConsumerAccessError("identity.verification_required");
    }
    const loadSub = async (id: string) => {
      try { return (await service.get(input.projectRoot, id)).definition; } catch { return null; }
    };
    const safeSubAgents = consumer
      ? await loadConsumerSubAgents(definition, loadSub)
      : visitorTools
        ? await loadAnonymousPublicSubAgents(definition, loadSub)
        : external && !anonymousPublic
          ? await loadConsumerSubAgents(definition, loadSub)
          : null;
    if (consumer && external && safeSubAgents === null) {
      throw new ConsumerAccessError("identity.setup_required");
    }
    if (visitorTools && definition.sub_agents.length > 0 && safeSubAgents === null) {
      throw new ConsumerAccessError("identity.setup_required");
    }
    if (external && !consumer && !anonymousPublic && definition.sub_agents.length > 0) {
      throw new ConsumerAccessError("identity.setup_required");
    }
    const consumerAuth = this.options.consumerAuthorization;
    const assertDelivery = async () => {
      if (consumer) {
        const live = await service.get(input.projectRoot, input.agentId);
        // The revision this entry point opens on now (its pin, or the current one); a change since the session opened ends delivery.
        // An entry point whose pin no longer resolves stops delivery the same way a moved pin does.
        const expected = await service
          .entryRevision(input.projectRoot, input.agentId, channelConsumer ? "channel" : entryOfSource(active.session.source))
          .catch(() => Number.NaN);
        if (!live.definition?.enabled || !consumerSessionCurrent(active.session, live.agent.revision, expected)) {
          throw new ConsumerAccessError("identity.not_available");
        }
        await consumerAuth!.validateConversation(sessionId, input.consumerSessionId!, input.agentId, active.session.revision);
      }
    };
    const capture = external ? "off" as const : definition.observability.capture;
    const rootId = spanId();
    const startedAt = new Date();
    const record = async (draft: Parameters<typeof prepareSpan>[1]) => {
      const span = prepareSpan(capture, draft);
      if (span) await service.recordSpan(input.projectRoot, span);
    };
    const toolStarts = new Map<string, Date>();
    const childSessions = new Map<string, string>();
    const childSessionOf = (call: ToolCall) => (isEvalSession(active.session) ? (childSessions.get(call.id) ?? childSessions.get(call.tool)) : undefined);
    let stopReason: { code: string; message: string } | undefined;
    let gateChain: Promise<unknown> = Promise.resolve();

    const evalConsumer = isEvalSession(active.session) ? this.options.evalConsumers?.get(sessionId) : undefined;
    const gateOne = async (call: ToolCall): Promise<GateDecision> => {
      if (active.session.source === EVAL_SESSION_SOURCE) {
        const gate = this.options.evalGates?.get(sessionId);
        if (!gate) return { allow: false, reason: "No eval policy is registered for this session." };
        const decision = gate.decide(call, definition);
        if (gate.recordOf(call.id)?.policyOutcome === "would_ask_first") {
          const at = new Date();
          await record({
            turnId: turn.id,
            parentSpanId: rootId,
            name: `approval ${call.tool}`,
            kind: "gate",
            status: "error",
            startedAt: at,
            endedAt: at,
            attributes: { "stageflow.approval.outcome": "would_ask_first", "gen_ai.tool.name": call.tool },
          });
        }
        if (!decision.allow) return decision;
        if (evalConsumer && allowConsumerToolCall(call.tool, definition.sub_agents)) {
          try {
            await evalConsumer.auth.check(sessionId, evalConsumer.consumerSessionId, input.agentId, call.tool, call.input, controller.signal);
          } catch {
            return { allow: false, reason: "identity.not_available" };
          }
        }
        return decision;
      }
      if (!isToolGranted(definition, call.tool)) {
        return { allow: false, reason: `Tool ${call.tool} is not granted to this agent.` };
      }
      const checkConsumer = async (): Promise<GateDecision> => {
        if (!external) return { allow: true };
        if (call.tool === PRESENT_UI_TOOL_NAME) {
          // A card kept in the conversation only shows what the agent wrote, so anyone the agent talks to may see one.
          // Artifact persistence publishes into the visitor's own session; anonymous visitors get that only with public tools.
          if (uiKeepsCardsInConversation(definition.ui) || consumer || (anonymousPublic && visitorTools)) return { allow: true };
          return { allow: false, reason: "identity.verification_required" };
        }
        if (anonymousPublic) {
          if (!visitorTools) {
            return { allow: false, reason: "This agent's tools are not available on the public chat page." };
          }
          if (isIdentityOnlyGrantId(definition, call.tool) || call.tool === "browser") {
            return { allow: false, reason: `${call.tool} is not available to visitors on a public link.` };
          }
          if (call.tool.startsWith("agent:")) {
            if (!safeSubAgents?.includes(call.tool.slice("agent:".length))) {
              return { allow: false, reason: "This sub-agent is not available to visitors on a public link." };
            }
            return { allow: true };
          }
          return { allow: true };
        }
        if (!consumer) return { allow: false, reason: "identity.verification_required" };
        try {
          await assertDelivery();
          if (call.tool.startsWith("agent:")) {
            if (!allowConsumerToolCall(call.tool, definition.sub_agents)) return { allow: false, reason: "identity.not_available" };
            return { allow: true };
          }
          if (!allowConsumerToolCall(call.tool, definition.sub_agents)) return { allow: false, reason: "identity.not_available" };
          await consumerAuth!.check(sessionId, input.consumerSessionId!, input.agentId, call.tool, call.input, controller.signal);
          return { allow: true };
        } catch (error) {
          if (error instanceof ConsumerStepUpRequired && channelConsumer) {
            stopReason = { code: "identity.step_up_required", message: error.reply };
            return { allow: false, reason: error.reply, stopTurn: true };
          }
          return { allow: false, reason: "identity.not_available" };
        }
      };
      const allowed = await checkConsumer();
      if (!allowed.allow) return allowed;
      if (!call.askFirst && !requiresAskFirst(definition, call.tool, input.projectRoot)) return allowed;
      const gateStart = new Date();
      const approval = await service.requestApproval(input.projectRoot, sessionId, {
        tool: call.tool,
        payload: call.input,
        turnId: turn.id,
        ...(call.askFirst ? { askFirst: true } : {}),
      });
      if (approval.status === "approved") return checkConsumer();
      // Parked unless the decision already landed between the request and now.
      const parked = await service.waitOnApproval(input.projectRoot, turn.id, approval.id);
      let outcome: "approved" | "denied" | "expired" | "aborted";
      if (parked === "waiting") {
        outcome = await service.approvalBroker.wait(approval.id, { expiresAt: approval.expiresAt, signal: controller.signal, now: () => service.clockMs() });
        if (outcome === "expired") await service.pendingApprovals(input.projectRoot);
        // A stopped turn must not leave its approval open: it could be approved later with nobody waiting.
        if (outcome === "aborted") await service.closeApproval(input.projectRoot, approval.id);
        else await service.resumeTurn(input.projectRoot, turn.id);
      } else {
        outcome = parked === "inactive" ? "aborted" : parked;
      }
      await record({
        turnId: turn.id,
        parentSpanId: rootId,
        name: `approval ${call.tool}`,
        kind: "gate",
        status: outcome === "approved" ? "ok" : "error",
        startedAt: gateStart,
        endedAt: new Date(),
        attributes: { "stageflow.approval.outcome": outcome, "gen_ai.tool.name": call.tool },
      });
      if (outcome === "approved") return checkConsumer();
      if (outcome === "aborted") return { allow: false, reason: "The turn was stopped.", stopTurn: true };
      if (outcome === "denied") return { allow: false, reason: `The operator denied ${call.tool}. Do not retry it; continue without it or explain.` };
      if (definition.approvals.on_timeout === "deny") {
        stopReason = { code: "agent.approval_expired", message: "Approval timed out" };
        return { allow: false, reason: "Approval timed out; the turn was ended.", stopTurn: true };
      }
      return { allow: false, reason: `Approval for ${call.tool} timed out and the action was skipped. Continue without it.` };
    };

    const uiParts: NonNullable<ConversationMessage["parts"]> = [];
    const hooks: TurnHooks = {
      gate: (call) => {
        const next = gateChain.then(() => gateOne(call));
        gateChain = next.catch(() => undefined);
        return next;
      },
      toolStarted: (call) => {
        toolStarts.set(call.id, new Date());
      },
      toolFinished: async (call, result) => {
        if (result.ok) {
          for (let index = uiParts.length - 1; index >= 0; index -= 1) {
            if (uiParts[index]?.kind === UI_PART_KIND_ERROR) uiParts.splice(index, 1);
          }
          uiParts.push(...uiPartsFromToolOutput(call.tool, result.output));
        } else if (call.tool === PRESENT_UI_TOOL_NAME) {
          let message = "That could not be shown.";
          try {
            const parsed = JSON.parse(result.output) as { message?: unknown };
            if (typeof parsed.message === "string" && parsed.message.trim()) message = parsed.message;
          } catch {
            message = result.output.trim() || message;
          }
          uiParts.push(uiErrorPart(message));
          input.onUiPreview?.({ phase: "error", message: uiErrorPart(message).message });
        }
        if (active.session.source === EVAL_SESSION_SOURCE) this.options.evalGates?.get(sessionId)?.observeFinished(call, result);
        const isAgent = call.tool.startsWith("agent:");
        await record({
          turnId: turn.id,
          parentSpanId: rootId,
          name: isAgent ? `invoke_agent ${call.tool.slice(6)}` : `execute_tool ${call.tool}`,
          kind: (isAgent ? "sub_agent" : "tool") as SpanKind,
          status: result.ok ? "ok" : "error",
          startedAt: toolStarts.get(call.id) ?? new Date(),
          endedAt: new Date(),
          attributes: {
            "gen_ai.tool.name": call.tool,
            ...(isEvalSession(active.session) ? { "gen_ai.tool.call.id": call.id } : {}),
            ...(childSessionOf(call) ? { "stageflow.sub_agent.session_id": childSessionOf(call)! } : {}),
          },
          input: call.tool === WORKING_STATE_TOOL_NAME ? scrubSecrets(toJson(call.input)) : toJson(call.input),
          output: result.output,
        });
      },
      modelFinished: async (info) => {
        await record({
          turnId: turn.id,
          parentSpanId: rootId,
          name: "chat",
          kind: "model",
          status: "ok",
          startedAt: info.startedAt,
          endedAt: info.endedAt,
          usage: { inputTokens: info.inputTokens, outputTokens: info.outputTokens },
          attributes: {
            "gen_ai.system": definition.model.backend,
            ...(info.model ? { "gen_ai.request.model": info.model } : {}),
            "gen_ai.usage.cost_usd": info.costUsd,
          },
        });
      },
      delegate: async (agentId, message, callId) => {
        if (external && !consumer && !visitorTools) throw new ConsumerAccessError("identity.not_available");
        if (visitorTools && !safeSubAgents?.includes(agentId)) throw new ConsumerAccessError("identity.not_available");
        if (consumer) return this.delegateConsumer(input, sessionId, definition, active.session.agentId, controller, agentId, message, callId, childSessions);
        assertDelegateAllowed(definition, agentId, this.depth);
        const child = new AgentConversation(this.options, this.depth + 1, controller.signal);
        const inEval = isEvalSession(active.session);
        const inherited: EvalSessionOverrides = { ...service.evalOverridesOf(active.session.id) };
        delete inherited.revision;
        try {
          const detail = await child.send({
            projectRoot: input.projectRoot,
            agentId,
            text: message,
            source: inEval ? EVAL_SESSION_SOURCE : "agent",
            author: active.session.agentId,
            ...(inEval ? { sourceRef: active.session.id, eval: inherited } : {}),
            onSessionOpened: (childId) => {
              childSessions.set(callId ?? `agent:${agentId}`, childId);
              const parentGate = inEval ? this.options.evalGates?.get(sessionId) : undefined;
              if (parentGate) this.options.evalGates!.set(childId, parentGate);
            },
          });
          return [...detail.messages].reverse().find((m) => m.role === "assistant")?.text ?? "(no reply)";
        } catch (error) {
          return `Sub-agent ${agentId} failed: ${isAgentError(error) ? error.code : "error"}${error instanceof Error && error.message !== (error as AgentError).code ? ` (${error.message})` : ""}`;
        }
      },
    };

    const stream = guardedStream(definition.guardrails, consumer ? undefined : input.onDelta);
    let result: Awaited<ReturnType<ConversationBackend["complete"]>>;
    try {
      await assertDelivery();
      if (consumer && controller.signal.aborted) throw new ConsumerAccessError("identity.not_available");
      const transcript = [...active.history, active.userMessage].map((m) => ({
        role: m.role,
        text: m.text,
        ...(m.parts?.length ? { parts: m.parts } : {}),
      }));
      const senderFact = channelSenderFact(active.session);
      result = await backend.complete({
        sessionId,
        projectRoot: input.projectRoot,
        definition,
        messages: [...fitHistory(transcript.slice(0, -1), definition.limits.long_context), transcript.at(-1)!],
        signal: controller.signal,
        onDelta: (text) => stream.push(text),
        ...(input.onUiPreview ? { onUiPreview: input.onUiPreview } : {}),
        hooks,
        ...(input.requestedTool ? { requestedTool: input.requestedTool } : {}),
        ...(senderFact ? { senderFact } : {}),
        ...(consumer && safeSubAgents ? { consumerSafeSubAgents: safeSubAgents } : {}),
        ...(visitorTools && safeSubAgents ? { anonymousPublicSafeSubAgents: safeSubAgents } : {}),
        ...(visitorTools ? { anonymousPublicTools: true } : {}),
        ...(evalConsumer
          ? {
              consumerTools: evalConsumer.auth.tools(sessionId, evalConsumer.consumerSessionId, input.agentId)
                .filter((tool) => isToolGranted(definition, tool.grantId))
                .map((tool) => ({
                  ...tool,
                  execute: async (args: Record<string, unknown>, signal: AbortSignal) => tool.execute(args, signal),
                })),
            }
          : consumer
            ? {
                consumerTools: consumerAuth!.tools(sessionId, input.consumerSessionId!, input.agentId)
                  .filter((tool) => isToolGranted(definition, tool.grantId))
                  .map((tool) => ({
                    ...tool,
                    execute: async (args: Record<string, unknown>, signal: AbortSignal) => {
                      await assertDelivery();
                      const output = await tool.execute(args, signal);
                      await assertDelivery();
                      return output;
                    },
                  })),
              }
            : external && !visitorTools
              ? { consumerTools: [] as const }
              : {}),
      });
      await assertDelivery();
    } catch (error) {
      stream.discard();
      const stepUp = error instanceof ConsumerStepUpRequired ? error.reply : undefined;
      if (stepUp) {
        await record({ turnId: turn.id, name: `invoke_agent ${definition.id}`, kind: "agent", status: "error", startedAt, endedAt: new Date(), attributes: { "error.type": "identity.step_up_required" } });
        const detail = await service.completeTurn(input.projectRoot, turn.id, {
          status: "failed",
          errorCode: "identity.step_up_required",
          assistantText: stepUp,
        });
        this.exportLive(input.projectRoot, active.session, definition, turn.id);
        return detail;
      }
      const code = isAgentError(error) ? error.code : "agent.backend_failed";
      await record({ turnId: turn.id, name: `invoke_agent ${definition.id}`, kind: "agent", status: "error", startedAt, endedAt: new Date(), attributes: { "error.type": code } });
      await service.completeTurn(input.projectRoot, turn.id, {
        status: "failed",
        errorCode: code,
        ...(turnFailureMessage(error) ? { errorMessage: turnFailureMessage(error) } : {}),
      });
      this.exportLive(input.projectRoot, active.session, definition, turn.id);
      throw error;
    }

    const cancelled = controller.signal.aborted;
    const usage: RuntimeUsage | undefined = result.usage;
    const endRoot = async (status: "ok" | "error" | "cancelled") => {
      const rootSpan = prepareSpan(capture, {
        turnId: turn.id,
        name: `invoke_agent ${definition.id}`,
        kind: "agent",
        status,
        startedAt,
        endedAt: new Date(),
        ...(usage ? { usage: { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens } } : {}),
        attributes: {
          "gen_ai.agent.name": definition.id,
          "stageflow.agent.revision": active.session.revision,
          ...(definition.model.id ? { "gen_ai.request.model": definition.model.id } : {}),
        },
        input: input.text,
        output: result.text,
      });
      if (rootSpan) await service.recordSpan(input.projectRoot, { ...rootSpan, id: rootId });
    };

    const guard = stream.release(result.text);
    if (!guard.ok) {
      await record({ turnId: turn.id, parentSpanId: rootId, name: "guardrail", kind: "guardrail", status: "error", startedAt: new Date(), endedAt: new Date(), attributes: { "stageflow.guardrail.pattern": guard.pattern } });
      await endRoot("error");
      await service.completeTurn(input.projectRoot, turn.id, {
        status: "failed",
        errorCode: "agent.guardrail_blocked",
        ...(usage ? { usage, costUsd: usage.costUsd } : {}),
      });
      this.exportLive(input.projectRoot, active.session, definition, turn.id);
      throw new AgentError("agent.guardrail_blocked", `Reply blocked by guardrail ${guard.pattern}`);
    }

    const evalScores = await this.score(input.projectRoot, definition, turn.id, rootId, result, controller.signal, external || cancelled || stopReason !== undefined || isEvalSession(active.session));
    await assertDelivery();
    const failed = stopReason !== undefined;
    await endRoot(cancelled ? "cancelled" : failed ? "error" : "ok");
    const detail = await service.completeTurn(input.projectRoot, turn.id, {
      status: failed ? "failed" : cancelled ? "cancelled" : "succeeded",
      ...(failed ? { errorCode: stopReason!.code } : {}),
      ...(result.text.length > 0 || uiParts.length > 0 ? { assistantText: failed && stopReason?.code === "identity.step_up_required" ? stopReason.message : result.text } : {}),
      ...(uiParts.length > 0
        ? {
            assistantParts: uiParts.some(isPresentedUiPart)
              ? uiParts.filter(isPresentedUiPart)
              : uiParts.filter((part) => part.kind === UI_PART_KIND_ERROR).slice(-1),
          }
        : {}),
      ...(usage ? { usage, costUsd: usage.costUsd } : {}),
      ...(evalScores.length > 0 ? { evalScores } : {}),
    });
    this.exportLive(input.projectRoot, active.session, definition, turn.id);
    if (consumer) {
      await assertDelivery();
      input.onDelta?.(result.text);
    }
    return detail;
  }

  private async delegateConsumer(
    input: SendTurnInput,
    sessionId: string,
    definition: AgentDefinition,
    parentAgentId: string,
    controller: AbortController,
    agentId: string,
    message: string,
    callId: string | undefined,
    childSessions: Map<string, string>,
  ): Promise<string> {
    const { service } = this.options;
    const consumerAuth = this.options.consumerAuthorization;
    try {
      if (!input.consumerSessionId || !consumerAuth) throw new ConsumerAccessError("identity.not_available");
      assertDelegateAllowed(definition, agentId, this.depth);
      const childDefinition = await service.get(input.projectRoot, agentId).then((detail) => detail.definition, () => null);
      const safe = childDefinition ? await loadConsumerSubAgents(childDefinition, async (id) => {
        try { return (await service.get(input.projectRoot, id)).definition; } catch { return null; }
      }) : null;
      if (!safe) throw new ConsumerAccessError("identity.not_available");
      const parent = await consumerAuth.conversation(sessionId, input.consumerSessionId, input.agentId);
      const childAuthority = await consumerAuth.narrowAuthority(parent, agentId, {
        actions: parent.actions, resources: parent.resources, expiresAt: parent.expiresAt,
      });
      const opened = await service.openSession(input.projectRoot, agentId, { source: "web_consumer", sourceRef: sessionId });
      await consumerAuth.bind(opened.id, childAuthority.sessionId, agentId, opened.revision);
      const child = new AgentConversation(this.options, this.depth + 1, controller.signal);
      const detail = await child.send({
        projectRoot: input.projectRoot, agentId, sessionId: opened.id, consumerSessionId: childAuthority.sessionId,
        text: message, source: "web_consumer", author: parentAgentId,
        onSessionOpened: (childId) => { childSessions.set(callId ?? `agent:${agentId}`, childId); },
      });
      return [...detail.messages].reverse().find((messageRow) => messageRow.role === "assistant")?.text ?? "(no reply)";
    } catch (error) {
      return `Sub-agent ${agentId} failed: ${isAgentError(error) ? error.code : "error"}${error instanceof Error && error.message !== (error as AgentError).code ? ` (${error.message})` : ""}`;
    }
  }

  private async score(
    projectRoot: string,
    definition: AgentDefinition,
    turnId: string,
    rootId: string,
    result: { text: string; toolOutputs: string[] },
    signal: AbortSignal,
    skip: boolean,
  ): Promise<Array<{ metric: string; score: number }>> {
    const { backend, service } = this.options;
    if (skip || isCapabilityDisabledByHost("evals") || !definition.evals.groundedness || !backend.judge || result.toolOutputs.length === 0 || !result.text.trim()) return [];
    const startedAt = new Date();
    try {
      const raw = await backend.judge({ projectRoot, definition, prompt: GROUNDEDNESS_PROMPT(result.text, result.toolOutputs), signal });
      const match = /(?:^|[^\d.])(1(?:\.0+)?|0?\.\d+|0)(?![\d])/.exec(raw.trim());
      if (!match) throw new Error("no score in judge output");
      const score = Math.min(1, Math.max(0, Number(match[1])));
      const span = prepareSpan(definition.observability.capture, {
        turnId, parentSpanId: rootId, name: "eval groundedness", kind: "guardrail", status: "ok", startedAt, endedAt: new Date(),
        attributes: { "gen_ai.evaluation.name": "groundedness", "gen_ai.evaluation.score.value": score },
      });
      if (span) await service.recordSpan(projectRoot, span);
      return [{ metric: "groundedness", score }];
    } catch (error) {
      this.options.logError?.(`groundedness eval failed: ${error instanceof Error ? error.message : String(error)}`);
      return [];
    }
  }

  /** Best-effort push to the configured OTLP collector; a collector outage never fails a turn. */
  private exportLive(projectRoot: string, session: { source: string }, definition: AgentDefinition, turnId: string): void {
    const sink = this.options.otlpSink;
    if (!sink || isEvalSession(session) || ["web", "web_public", "web_consumer"].includes(session.source)
      || !definition.observability.otlp || definition.observability.capture === "off") return;
    void (async () => {
      try {
        await sink(await this.options.service.exportTurnOtlp(projectRoot, turnId));
      } catch (error) {
        this.options.logError?.(`OTLP export failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    })();
  }
}
