import { createHash } from "node:crypto";
import path from "node:path";
import { parseUiPart, type UiPart } from "../artifacts/uiPart.js";
import { agentDefinitionSchema, type AgentDefinition, type AgentIssue } from "../config/loadAgent.js";

/**
 * Row types for project agents. Reads and writes go through `AgentStorePort`.
 * The SQLite implementation is `SqliteAgentStore`.
 */

export type RevisionSource = "console" | "file" | "author" | "restore" | "api";
/**
 * The one list of session statuses. The database CHECK (migration 013), the HTTP filter and the MCP tool schema all
 * read this. `held` is kept because the CHECK allows it and old rows may carry it; nothing writes it any more.
 */
export const SESSION_STATUSES = ["open", "running", "waiting", "held", "closed"] as const;
export type SessionStatus = (typeof SESSION_STATUSES)[number];
export function isSessionStatus(value: string): value is SessionStatus {
  return (SESSION_STATUSES as readonly string[]).includes(value);
}
export type TurnStatus = "running" | "waiting" | "succeeded" | "failed" | "cancelled";
export type ApprovalStatus = "pending" | "approved" | "denied" | "expired";
export type ApprovalActor = { kind: "operator" } | { kind: "channel"; channelId: string };
export type OutboundSendState = "submitted" | "unknown";

export type AgentDefinitionRow = {
  agentId: string;
  currentRevision: number;
  archived: boolean;
  fileHash: string | null;
  issues: AgentIssue[];
  createdAt: string;
  updatedAt: string;
};

export type AgentRevision = {
  agentId: string;
  revision: number;
  definition: AgentDefinition;
  yaml: string;
  source: RevisionSource;
  author: string | null;
  summary: string | null;
  restoredFrom: number | null;
  createdAt: string;
};

export type AgentRevisionMeta = Omit<AgentRevision, "definition" | "yaml">;

export type AgentSession = {
  id: string;
  agentId: string;
  revision: number;
  backend: "pi" | "claude";
  status: SessionStatus;
  source: string;
  sourceRef: string | null;
  threadKey: string | null;
  /** Previous session when a channel thread rolled for turns or minutes. */
  rolledFromSessionId?: string;
  /**
   * The agent's current revision when the session opened. It differs from `revision` when an entry point
   * pinned an older one. Absent on sessions from before pins, where it equals `revision`.
   */
  currentRevisionAtOpen?: number;
  title: string | null;
  createdAt: string;
  updatedAt: string;
};

/** A session row plus rollups over its turns, for list views. */
export type AgentSessionListItem = AgentSession & {
  turnCount: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number | null;
  lastTurnStatus: TurnStatus | null;
};

export type AgentMessage = {
  id: string;
  sessionId: string;
  seq: number;
  turnId: string | null;
  role: "user" | "assistant";
  author: string | null;
  text: string;
  /** Structured ui parts. Absent when the message is only text. */
  parts?: UiPart[];
  createdAt: string;
};

export type AgentTurn = {
  id: string;
  sessionId: string;
  seq: number;
  revision: number;
  traceId: string;
  status: TurnStatus;
  errorCode: string | null;
  /** Why a failed turn failed, beside its code (for example the provider's refusal). Absent or null otherwise. */
  errorMessage?: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  costUsd: number | null;
  startedAt: string;
  endedAt: string | null;
};

export type DeliveryState = "pending" | "sending" | "delivered" | "failed" | "unknown";

/** A reply on a channel and how getting it to the person went. */
export type AgentDelivery = {
  turnId: string;
  sessionId: string;
  connectionId: string;
  provider: string;
  replyTo: string;
  text: string;
  state: DeliveryState;
  attempts: number;
  errorCode: string | null;
  errorMessage: string | null;
  /** True when a later attempt may work (a definite failure that is not a configuration problem). */
  retryable: boolean;
  nextAttemptAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export type AgentSpan = {
  id: string;
  turnId: string;
  parentSpanId: string | null;
  name: string;
  kind: string;
  status: string;
  startedAt: string;
  endedAt: string | null;
  durationMs: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  attributes: Record<string, unknown>;
  inputText: string | null;
  outputText: string | null;
};

export type AgentApproval = {
  id: string;
  sessionId: string;
  turnId: string | null;
  tool: string;
  payload: Record<string, unknown>;
  payloadHash: string;
  status: ApprovalStatus;
  createdAt: string;
  expiresAt: string;
  decidedAt: string | null;
  actor: ApprovalActor | null;
};

export type AgentEvalScore = { turnId: string; metric: string; score: number; recordedAt: string };

export type SessionQuery = {
  status?: SessionStatus;
  source?: string;
  search?: string;
  limit: number;
  /** Opaque cursor from a previous page. */
  cursor?: string;
  /** Eval sessions are hidden unless an internal reader (eval read models, tests) asks for them. */
  includeEval?: boolean;
};

export type SessionStats = {
  total: number;
  active: number;
  last7Days: number;
  waiting: number;
  lastActivityAt: string | null;
  /** Turns that ended in the window, and how many of those succeeded. */
  turnsFinished7d: number;
  turnsSucceeded7d: number;
  /** Sum of known turn costs in the window; null when no turn reported a cost. */
  cost7d: number | null;
  /** Sum of known turn costs across every session, all time; null when no turn reported a cost. */
  costTotal: number | null;
};

export function agentProjectKey(projectRoot: string): string {
  return createHash("sha256").update(path.resolve(projectRoot)).digest("hex").slice(0, 16);
}
