import type { AgentDefinition, AgentIssue } from "../config/loadAgent.js";
import type { OwnerScope } from "../owner/ownerScope.js";
import type {
  AgentApproval,
  AgentDefinitionRow,
  AgentDelivery,
  AgentEvalScore,
  AgentMessage,
  AgentRevision,
  AgentRevisionMeta,
  AgentSession,
  AgentSessionListItem,
  AgentSpan,
  AgentTurn,
  ApprovalActor,
  ApprovalStatus,
  OutboundSendState,
  RevisionSource,
  SessionQuery,
  SessionStats,
  SessionStatus,
  TurnStatus,
} from "./store.js";

export type DefinitionStatePatch = { archived?: boolean; fileHash?: string | null; issues?: AgentIssue[] };

export type AppendRevisionInput = {
  definition: AgentDefinition;
  yaml: string;
  source: RevisionSource;
  author?: string | null;
  summary?: string | null;
  restoredFrom?: number | null;
  fileHash: string;
  now: string;
};

export type SessionPatch = Partial<Pick<AgentSession, "status" | "backend" | "title">>;

export type TurnFinishPatch = Pick<AgentTurn, "status" | "errorCode" | "inputTokens" | "outputTokens" | "costUsd" | "endedAt"> & {
  /** Why the turn failed, kept beside its code; a store reads it back on the turn (`AgentTurn.errorMessage`). */
  errorMessage?: string | null;
};

export type DeliveryPatch = Partial<
  Pick<AgentDelivery, "state" | "attempts" | "errorCode" | "errorMessage" | "retryable" | "nextAttemptAt">
>;

export type ApprovalDecisionPatch = {
  status: Exclude<ApprovalStatus, "pending">;
  decidedAt: string;
  actor: ApprovalActor | null;
};

/** One atomic start (or resume) of a turn, including the user message and the session moving to running. */
export type StartTurnInput = {
  sessionId: string;
  now: string;
  resumeTurnId?: string;
  text: string;
  author: string | null;
  messageId: string;
  turnId: string;
  traceId: string;
  revision: number;
  rolledFromSessionId?: string;
  allowCarriedHistory: boolean;
  carryLimit: number;
  /** Set when the session has no title yet. */
  title: string | null;
};

export type StartedTurn = {
  session: AgentSession & { projectKey: string };
  turn: AgentTurn;
  history: AgentMessage[];
  userMessage: AgentMessage;
};

export type CommitTurnFinishInput = {
  turnId: string;
  sessionId: string;
  now: string;
  assistant?: Omit<AgentMessage, "seq" | "sessionId" | "turnId" | "role">;
  outcome: TurnFinishPatch;
  evalScores?: Array<{ metric: string; score: number }>;
  sessionStatus: SessionStatus;
};

export type CommitApprovalDecisionInput = {
  approvalId: string;
  sessionId: string;
  payloadHash: string;
  status: "approved" | "denied";
  decidedAt: string;
  actor: ApprovalActor | null;
  markExecuted: boolean;
};

/** Which agent holds a web chat link. Claims are Host-wide: one slug, one agent, across every owner and root. */
export type WebChatSlugClaim = { slug: string; owner: OwnerScope; projectKey: string; agentId: string; claimedAt: string };

/**
 * Agent tables. Every method is async and scoped to one owner. Multi-step writes that must
 * succeed or fail together are their own methods; there is no generic transaction callback.
 */
export interface AgentStorePort {
  listDefinitions(owner: OwnerScope, projectKey: string): Promise<AgentDefinitionRow[]>;
  getDefinition(owner: OwnerScope, projectKey: string, agentId: string): Promise<AgentDefinitionRow | undefined>;
  updateDefinitionState(owner: OwnerScope, projectKey: string, agentId: string, patch: DefinitionStatePatch, now: string): Promise<void>;
  appendRevision(owner: OwnerScope, projectKey: string, input: AppendRevisionInput): Promise<number>;
  recordInvalidNewDefinition(owner: OwnerScope, projectKey: string, agentId: string, fileHash: string, issues: AgentIssue[], now: string): Promise<void>;
  getRevision(owner: OwnerScope, projectKey: string, agentId: string, revision: number): Promise<AgentRevision | undefined>;
  listRevisions(owner: OwnerScope, projectKey: string, agentId: string): Promise<AgentRevisionMeta[]>;

  insertSession(owner: OwnerScope, projectKey: string, session: AgentSession): Promise<void>;
  getSession(owner: OwnerScope, sessionId: string): Promise<(AgentSession & { projectKey: string }) | undefined>;
  findSessionByThread(owner: OwnerScope, projectKey: string, agentId: string, threadKey: string): Promise<AgentSession | undefined>;
  clearSessionThread(owner: OwnerScope, sessionId: string, now: string): Promise<void>;
  updateSession(owner: OwnerScope, sessionId: string, patch: SessionPatch, now: string): Promise<void>;
  listSessions(owner: OwnerScope, projectKey: string, agentId: string | undefined, query: SessionQuery): Promise<{ sessions: AgentSessionListItem[]; nextCursor: string | null }>;
  listSessionsForRef(owner: OwnerScope, projectKey: string, agentId: string, source: string, sourceRef: string, limit: number, includeEval?: boolean): Promise<AgentSession[]>;
  sessionStats(owner: OwnerScope, projectKey: string, agentId: string | undefined, since: string, includeEval?: boolean): Promise<SessionStats>;
  listChildSessions(owner: OwnerScope, parentId: string): Promise<AgentSession[]>;
  listEvalRootSessions(owner: OwnerScope, filter?: { sourceRefs?: string[]; createdBefore?: string }): Promise<AgentSession[]>;
  deleteSessions(owner: OwnerScope, sessionIds: string[]): Promise<void>;
  sessionIdsOf(owner: OwnerScope, projectKey: string, agentId: string): Promise<string[]>;

  appendMessage(owner: OwnerScope, message: Omit<AgentMessage, "seq">): Promise<AgentMessage>;
  listMessages(owner: OwnerScope, sessionId: string): Promise<AgentMessage[]>;
  moveMessageToTurn(owner: OwnerScope, messageId: string, turnId: string): Promise<void>;

  insertTurn(owner: OwnerScope, turn: Omit<AgentTurn, "seq">): Promise<AgentTurn>;
  finishTurn(owner: OwnerScope, turnId: string, patch: TurnFinishPatch): Promise<void>;
  setTurnOutcome(owner: OwnerScope, turnId: string, status: TurnStatus, errorCode: string | null): Promise<void>;
  setTurnStatus(owner: OwnerScope, turnId: string, status: TurnStatus): Promise<void>;
  getTurn(owner: OwnerScope, turnId: string): Promise<AgentTurn | undefined>;
  listTurns(owner: OwnerScope, sessionId: string): Promise<AgentTurn[]>;
  interruptedTurnIds(owner: OwnerScope): Promise<string[]>;
  failInterruptedTurns(owner: OwnerScope, now: string): Promise<number>;

  insertDelivery(owner: OwnerScope, delivery: AgentDelivery): Promise<void>;
  getDelivery(owner: OwnerScope, turnId: string): Promise<AgentDelivery | undefined>;
  listDeliveries(owner: OwnerScope, sessionId: string): Promise<AgentDelivery[]>;
  updateDelivery(owner: OwnerScope, turnId: string, patch: DeliveryPatch, now: string): Promise<void>;
  claimDelivery(owner: OwnerScope, turnId: string, states: string[], now: string, options?: { dueRetry?: boolean }): Promise<AgentDelivery | undefined>;
  dueDeliveries(owner: OwnerScope, now: string): Promise<AgentDelivery[]>;
  settleInterruptedDeliveries(owner: OwnerScope, now: string): Promise<string[]>;
  latestUndelivered(owner: OwnerScope, agentId: string, projectKey: string): Promise<AgentDelivery | undefined>;

  insertSpan(owner: OwnerScope, span: AgentSpan): Promise<void>;
  listSpansForTurn(owner: OwnerScope, turnId: string): Promise<AgentSpan[]>;
  listSpansForSession(owner: OwnerScope, sessionId: string): Promise<AgentSpan[]>;
  recordEvalScore(owner: OwnerScope, score: AgentEvalScore): Promise<void>;
  listEvalScores(owner: OwnerScope, sessionId: string): Promise<AgentEvalScore[]>;

  insertApproval(owner: OwnerScope, approval: AgentApproval): Promise<void>;
  getPendingApproval(owner: OwnerScope, sessionId: string): Promise<AgentApproval | undefined>;
  findApprovalByPayload(owner: OwnerScope, sessionId: string, payloadHash: string): Promise<AgentApproval | undefined>;
  listApprovals(owner: OwnerScope, sessionId: string): Promise<AgentApproval[]>;
  listPendingApprovals(owner: OwnerScope, projectKey: string, includeEval?: boolean): Promise<Array<AgentApproval & { agentId: string }>>;
  decideApproval(owner: OwnerScope, approvalId: string, patch: ApprovalDecisionPatch): Promise<void>;
  expireApprovals(owner: OwnerScope, now: string): Promise<Array<{ approvalId: string; sessionId: string }>>;
  closePendingApprovalsOfTurn(owner: OwnerScope, turnId: string, now: string): Promise<string[]>;
  getApproval(owner: OwnerScope, approvalId: string): Promise<AgentApproval | undefined>;
  markPayloadExecuted(owner: OwnerScope, sessionId: string, payloadHash: string, now: string): Promise<void>;
  hasExecutedPayload(owner: OwnerScope, sessionId: string, payloadHash: string): Promise<boolean>;

  getOutboundState(owner: OwnerScope, sessionId: string, operationKey: string): Promise<OutboundSendState | undefined>;
  setOutboundState(owner: OwnerScope, sessionId: string, operationKey: string, state: OutboundSendState, now: string): Promise<void>;
  /**
   * Insert `unknown` only when this owner has no row yet. `claimed` means this caller may submit.
   * Any existing state is returned instead, so two callers cannot both submit.
   */
  claimOutbound(owner: OwnerScope, sessionId: string, operationKey: string, now: string): Promise<"claimed" | OutboundSendState>;
  getScheduleNextRun(owner: OwnerScope, projectKey: string, agentId: string): Promise<string | undefined>;
  setScheduleNextRun(owner: OwnerScope, projectKey: string, agentId: string, nextRunAt: string): Promise<void>;
  /**
   * Claims a web chat slug for an agent, Host-wide. The first claim wins: when another agent (of any owner or root)
   * already holds the slug, nothing changes and that claim is returned. Claiming a slug the agent holds is a no-op.
   * Returns the claim that holds the slug afterwards. Atomic: two concurrent claims never both win.
   */
  claimWebChatSlug(claim: WebChatSlugClaim): Promise<WebChatSlugClaim>;
  /** The claim on a slug, of any owner, or undefined. */
  getWebChatSlugClaim(slug: string): Promise<WebChatSlugClaim | undefined>;
  /** Gives up a slug, only when this owner's agent in this project holds it (a rotated link). */
  releaseWebChatSlug(owner: OwnerScope, projectKey: string, agentId: string, slug: string): Promise<void>;

  /** Resume a running turn or open a new one, with its user message, in one transaction. */
  startTurn(owner: OwnerScope, input: StartTurnInput): Promise<StartedTurn>;
  /** Insert a pending approval and park the session on it. */
  recordApprovalWait(owner: OwnerScope, approval: AgentApproval): Promise<void>;
  /** Give a channel thread to a new session. Clears the previous session's thread key first when there is one. */
  adoptThreadSession(owner: OwnerScope, projectKey: string, previousSessionId: string | null, session: AgentSession, now: string): Promise<void>;
  /** Park a running turn and its session on a person. */
  pauseTurnForApproval(owner: OwnerScope, turnId: string, sessionId: string, now: string): Promise<void>;
  /** A waiting turn is running again, and so is its session. */
  resumeTurnAfterApproval(owner: OwnerScope, turnId: string, sessionId: string, now: string): Promise<void>;
  /** Reply, outcome, scores, closed approvals and session status, together. Returns the approval ids closed. */
  commitTurnFinish(owner: OwnerScope, input: CommitTurnFinishInput): Promise<string[]>;
  /** Record a decision, optionally the executed payload, and reopen the session. */
  commitApprovalDecision(owner: OwnerScope, input: CommitApprovalDecisionInput): Promise<void>;
}
