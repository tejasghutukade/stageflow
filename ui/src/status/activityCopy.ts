import { operatorActionText, type OperatorActor } from "../../../src/types/operatorActor.ts";
import type { PendingPrompt, StageAnswer, StageLogEvent } from "../api/types";
import { formatTokenCount } from "../redesign/runs/stageUsage";
import { waitingOnYouTitle } from "./runStatus";

const ACTIVITY_SNIPPET_LIMIT = 160;

function activitySnippet(text: string, limit = ACTIVITY_SNIPPET_LIMIT): string {
  const trimmed = text.trim();
  if (trimmed.length <= limit) return trimmed;
  return `${trimmed.slice(0, limit)}…`;
}

function describeOperatorPrompt(event: StageLogEvent): string | undefined {
  const prompt = event.prompt;
  if (!prompt || typeof prompt !== "object") return undefined;
  const p = prompt as PendingPrompt;
  if (p.kind === "multi_question") {
    const n = p.questions?.length ?? 0;
    return n === 1 ? "1 question" : `${n} questions`;
  }
  if (typeof p.message === "string" && p.message.trim()) {
    return activitySnippet(p.message);
  }
  return undefined;
}

function describeContextCompacted(event: StageLogEvent): string | undefined {
  const before = event.tokensBefore;
  if (typeof before !== "number") return undefined;
  const after = typeof event.tokensAfter === "number" ? formatTokenCount(event.tokensAfter) : "?";
  const chars = typeof event.summaryChars === "number" ? `, summary ${formatTokenCount(event.summaryChars)} chars` : "";
  const cost = typeof event.costUsd === "number" && Number.isFinite(event.costUsd) ? `, $${event.costUsd.toFixed(3)}` : "";
  return `${formatTokenCount(before)} -> ${after} tokens${chars}${cost}`;
}

function describeOperatorAnswer(event: StageLogEvent): string | undefined {
  const answer = event.answer;
  if (!answer || typeof answer !== "object") return undefined;
  const a = answer as StageAnswer;
  if (a.kind === "free_text") {
    return typeof a.text === "string" ? activitySnippet(a.text) : undefined;
  }
  if (a.kind === "confirm" || a.kind === "artifact_backed") {
    const decision = a.decision;
    const note =
      typeof a.text === "string" && a.text.trim()
        ? activitySnippet(a.text)
        : undefined;
    if (decision && note) return `${decision} — ${note}`;
    if (decision) return decision;
    return note;
  }
  if (a.kind === "multi_question") {
    const n = Object.keys(a.answers ?? {}).length;
    return n === 1 ? "1 answer" : `${n} answers`;
  }
  return undefined;
}

export function formatActivityLabel(event: StageLogEvent): string {
  switch (event.event) {
    case "started":
      return "Stage started";
    case "succeeded":
      return "Stage succeeded";
    case "failed":
      return "Stage failed";
    case "interrupted":
      return "Stage interrupted";
    case "agent_start":
      return "Agent started";
    case "agent_end":
      return "Agent settled";
    case "turn_start":
      return "Turn";
    case "tool_start":
      return `→ ${event.toolName ?? "tool"}`;
    case "tool_end":
      return event.isError
        ? `✕ ${event.toolName ?? "tool"}`
        : `✓ ${event.toolName ?? "tool"}`;
    case "tool_progress":
      return `│ ${event.toolName ?? "tool"}`;
    case "message": {
      const role = event.role ?? "message";
      if (event.text) return `${role}: ${event.text}`;
      return role;
    }
    case "context_usage":
      return `Context ${typeof event.percent === "number" ? `${event.percent}%` : ""}`.trim();
    case "context_compacted":
      return "Context compacted";
    case "turn_retried_after_restart":
      if (event.from === "start") return "Attempt restarted after Host restart";
      if (event.from === "tool_call") return "Open tool call closed after Host restart";
      return "Turn retried after Host restart";
    case "model_remapped":
      return "Model remapped";
    case "operator_prompt":
      return "Operator prompt";
    case "operator_answer":
      return "Operator answer";
    case "waiting_for_input":
      return waitingOnYouTitle();
    case "resumed":
      return "Stage resumed";
    case "feedback_loop_decided":
      return "Feedback loop decided";
    default:
      return event.event;
  }
}

function describeFeedbackLoopDecided(event: StageLogEvent): string | undefined {
  const decision = event.decision;
  if (
    decision !== "extend" &&
    decision !== "continue" &&
    decision !== "abandon"
  ) {
    return undefined;
  }
  const reason =
    typeof event.reason === "string" && event.reason.trim()
      ? activitySnippet(event.reason)
      : undefined;
  return reason ? `${decision} — ${reason}` : decision;
}

export function formatActivityDescription(event: StageLogEvent): string | undefined {
  if (event.event === "tool_start" && event.argsPreview) return event.argsPreview;
  if (event.event === "tool_end" && event.resultPreview) return event.resultPreview;
  if (event.event === "tool_progress" && event.textPreview) return event.textPreview;
  if (event.event === "failed" && event.reason) {
    const actor = event.actor as OperatorActor | undefined;
    return actor ? `${event.reason} — ${operatorActionText(event.reason, actor, event.at)}` : event.reason;
  }
  if (event.event === "interrupted" && event.reason) return event.reason;
  if (event.event === "turn_start" && event.reason) return event.reason;
  if (event.event === "model_remapped") return `${event.authored} → ${event.resolved}`;
  if (event.event === "context_compacted") return describeContextCompacted(event);
  if (event.event === "operator_prompt") return describeOperatorPrompt(event);
  if (event.event === "operator_answer") return describeOperatorAnswer(event);
  if (event.event === "feedback_loop_decided") return describeFeedbackLoopDecided(event);
  return undefined;
}
