import type Database from "better-sqlite3";
import { parseUiPart, type UiPart } from "../../artifacts/uiPart.js";
import { agentDefinitionSchema, type AgentDefinition, type AgentIssue } from "../../config/loadAgent.js";
import { ownerScope, type OwnerScope } from "../../owner/ownerScope.js";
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
  DeliveryState,
  OutboundSendState,
  RevisionSource,
  SessionQuery,
  SessionStats,
  SessionStatus,
  TurnStatus,
} from "../../agents/store.js";
import type {
  AgentStorePort,
  AppendRevisionInput,
  ApprovalDecisionPatch,
  CommitApprovalDecisionInput,
  CommitTurnFinishInput,
  DefinitionStatePatch,
  DeliveryPatch,
  SessionPatch,
  StartedTurn,
  StartTurnInput,
  TurnFinishPatch,
  WebChatSlugClaim,
} from "../../agents/storePort.js";

const HIDE_EVAL = "source <> 'eval'";

type Row = Record<string, unknown>;

const str = (value: unknown): string => value as string;
const strOrNull = (value: unknown): string | null => (value === null || value === undefined ? null : (value as string));
const numOrNull = (value: unknown): number | null => (value === null || value === undefined ? null : Number(value));

function toDefinitionRow(row: Row): AgentDefinitionRow {
  return {
    agentId: str(row.agent_id),
    currentRevision: Number(row.current_revision),
    archived: row.archived === 1,
    fileHash: strOrNull(row.file_hash),
    issues: row.issues_json ? (JSON.parse(str(row.issues_json)) as AgentIssue[]) : [],
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
  };
}

function toRevisionMeta(row: Row): AgentRevisionMeta {
  return {
    agentId: str(row.agent_id),
    revision: Number(row.revision),
    source: str(row.source) as RevisionSource,
    author: strOrNull(row.author),
    summary: strOrNull(row.summary),
    restoredFrom: numOrNull(row.restored_from),
    createdAt: str(row.created_at),
  };
}

function withCurrentDefaults(stored: AgentDefinition): AgentDefinition {
  const parsed = agentDefinitionSchema.safeParse(stored);
  return parsed.success ? parsed.data : stored;
}

function toRevision(row: Row): AgentRevision {
  return {
    ...toRevisionMeta(row),
    definition: withCurrentDefaults(JSON.parse(str(row.definition_json)) as AgentDefinition),
    yaml: str(row.yaml_text),
  };
}

function toSession(row: Row): AgentSession {
  return {
    id: str(row.session_id),
    agentId: str(row.agent_id),
    revision: Number(row.revision),
    backend: str(row.backend) as AgentSession["backend"],
    status: str(row.status) as SessionStatus,
    source: str(row.source),
    sourceRef: strOrNull(row.source_ref),
    threadKey: strOrNull(row.thread_key),
    ...(strOrNull(row.rolled_from_session_id)
      ? { rolledFromSessionId: strOrNull(row.rolled_from_session_id)! }
      : {}),
    ...(row.current_revision_at_open !== null && row.current_revision_at_open !== undefined
      ? { currentRevisionAtOpen: Number(row.current_revision_at_open) }
      : {}),
    title: strOrNull(row.title),
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
  };
}

function partsFromRow(raw: unknown): UiPart[] | undefined {
  if (typeof raw !== "string" || raw.length === 0) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed)) return undefined;
  const parts: UiPart[] = [];
  for (const item of parsed) {
    const part = parseUiPart(item);
    if (part.ok) parts.push(part.part);
  }
  return parts.length > 0 ? parts : undefined;
}

function toMessage(row: Row): AgentMessage {
  const parts = partsFromRow(row.parts_json);
  return {
    id: str(row.message_id),
    sessionId: str(row.session_id),
    seq: Number(row.seq),
    turnId: strOrNull(row.turn_id),
    role: str(row.role) as AgentMessage["role"],
    author: strOrNull(row.author),
    text: str(row.text),
    ...(parts ? { parts } : {}),
    createdAt: str(row.created_at),
  };
}

function toTurn(row: Row): AgentTurn {
  return {
    id: str(row.turn_id),
    sessionId: str(row.session_id),
    seq: Number(row.seq),
    revision: Number(row.revision),
    traceId: str(row.trace_id),
    status: str(row.status) as TurnStatus,
    errorCode: strOrNull(row.error_code),
    errorMessage: strOrNull(row.error_message),
    inputTokens: numOrNull(row.input_tokens),
    outputTokens: numOrNull(row.output_tokens),
    costUsd: numOrNull(row.cost_usd),
    startedAt: str(row.started_at),
    endedAt: strOrNull(row.ended_at),
  };
}

function toDelivery(row: Row): AgentDelivery {
  return {
    turnId: str(row.turn_id),
    sessionId: str(row.session_id),
    connectionId: str(row.connection_id),
    provider: str(row.provider),
    replyTo: str(row.reply_to),
    text: str(row.text),
    state: str(row.state) as DeliveryState,
    attempts: Number(row.attempts),
    errorCode: strOrNull(row.error_code),
    errorMessage: strOrNull(row.error_message),
    retryable: Number(row.retryable) === 1,
    nextAttemptAt: strOrNull(row.next_attempt_at),
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
  };
}

function toSpan(row: Row): AgentSpan {
  return {
    id: str(row.span_id),
    turnId: str(row.turn_id),
    parentSpanId: strOrNull(row.parent_span_id),
    name: str(row.name),
    kind: str(row.kind),
    status: str(row.status),
    startedAt: str(row.started_at),
    endedAt: strOrNull(row.ended_at),
    durationMs: numOrNull(row.duration_ms),
    inputTokens: numOrNull(row.input_tokens),
    outputTokens: numOrNull(row.output_tokens),
    attributes: JSON.parse(str(row.attributes_json)) as Record<string, unknown>,
    inputText: strOrNull(row.input_text),
    outputText: strOrNull(row.output_text),
  };
}

function toApproval(row: Row): AgentApproval {
  return {
    id: str(row.approval_id),
    sessionId: str(row.session_id),
    turnId: strOrNull(row.turn_id),
    tool: str(row.tool),
    payload: JSON.parse(str(row.payload_json)) as Record<string, unknown>,
    payloadHash: str(row.payload_hash),
    status: str(row.status) as ApprovalStatus,
    createdAt: str(row.created_at),
    expiresAt: str(row.expires_at),
    decidedAt: strOrNull(row.decided_at),
    actor: row.actor_json ? (JSON.parse(str(row.actor_json)) as ApprovalActor) : null,
  };
}

function encodeCursor(updatedAt: string, sessionId: string): string {
  return Buffer.from(JSON.stringify([updatedAt, sessionId])).toString("base64url");
}

function decodeCursor(cursor: string): [string, string] | undefined {
  try {
    const value = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as unknown;
    if (Array.isArray(value) && value.length === 2 && value.every((item) => typeof item === "string")) {
      return value as [string, string];
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function requireSession(
  session: (AgentSession & { projectKey: string }) | undefined,
): AgentSession & { projectKey: string } {
  if (!session) throw new Error("agent session missing");
  return session;
}

export class SqliteAgentStore implements AgentStorePort {
  constructor(private readonly db: Database.Database) {}

  async listDefinitions(owner: OwnerScope, projectKey: string): Promise<AgentDefinitionRow[]> {
    return this.listDefinitionsSync(owner, projectKey);
  }

  async getDefinition(owner: OwnerScope, projectKey: string, agentId: string): Promise<AgentDefinitionRow | undefined> {
    return this.getDefinitionSync(owner, projectKey, agentId);
  }

  async updateDefinitionState(
    owner: OwnerScope,
    projectKey: string,
    agentId: string,
    patch: DefinitionStatePatch,
    now: string,
  ): Promise<void> {
    this.updateDefinitionStateSync(owner, projectKey, agentId, patch, now);
  }

  async appendRevision(owner: OwnerScope, projectKey: string, input: AppendRevisionInput): Promise<number> {
    return this.db.transaction(() => this.appendRevisionSync(owner, projectKey, input))();
  }

  async recordInvalidNewDefinition(
    owner: OwnerScope,
    projectKey: string,
    agentId: string,
    fileHash: string,
    issues: AgentIssue[],
    now: string,
  ): Promise<void> {
    this.recordInvalidNewDefinitionSync(owner, projectKey, agentId, fileHash, issues, now);
  }

  async getRevision(
    owner: OwnerScope,
    projectKey: string,
    agentId: string,
    revision: number,
  ): Promise<AgentRevision | undefined> {
    return this.getRevisionSync(owner, projectKey, agentId, revision);
  }

  async listRevisions(owner: OwnerScope, projectKey: string, agentId: string): Promise<AgentRevisionMeta[]> {
    return this.listRevisionsSync(owner, projectKey, agentId);
  }

  async insertSession(owner: OwnerScope, projectKey: string, session: AgentSession): Promise<void> {
    this.insertSessionSync(owner, projectKey, session);
  }

  async getSession(owner: OwnerScope, sessionId: string): Promise<(AgentSession & { projectKey: string }) | undefined> {
    return this.getSessionSync(owner, sessionId);
  }

  async findSessionByThread(
    owner: OwnerScope,
    projectKey: string,
    agentId: string,
    threadKey: string,
  ): Promise<AgentSession | undefined> {
    return this.findSessionByThreadSync(owner, projectKey, agentId, threadKey);
  }

  async clearSessionThread(owner: OwnerScope, sessionId: string, now: string): Promise<void> {
    this.clearSessionThreadSync(owner, sessionId, now);
  }

  async updateSession(owner: OwnerScope, sessionId: string, patch: SessionPatch, now: string): Promise<void> {
    this.updateSessionSync(owner, sessionId, patch, now);
  }

  async listSessions(
    owner: OwnerScope,
    projectKey: string,
    agentId: string | undefined,
    query: SessionQuery,
  ): Promise<{ sessions: AgentSessionListItem[]; nextCursor: string | null }> {
    return this.listSessionsSync(owner, projectKey, agentId, query);
  }

  async listSessionsForRef(
    owner: OwnerScope,
    projectKey: string,
    agentId: string,
    source: string,
    sourceRef: string,
    limit: number,
    includeEval = false,
  ): Promise<AgentSession[]> {
    return this.listSessionsForRefSync(owner, projectKey, agentId, source, sourceRef, limit, includeEval);
  }

  async sessionStats(
    owner: OwnerScope,
    projectKey: string,
    agentId: string | undefined,
    since: string,
    includeEval = false,
  ): Promise<SessionStats> {
    return this.sessionStatsSync(owner, projectKey, agentId, since, includeEval);
  }

  async listChildSessions(owner: OwnerScope, parentId: string): Promise<AgentSession[]> {
    return this.listChildSessionsSync(owner, parentId);
  }

  async listEvalRootSessions(
    owner: OwnerScope,
    filter: { sourceRefs?: string[]; createdBefore?: string } = {},
  ): Promise<AgentSession[]> {
    return this.listEvalRootSessionsSync(owner, filter);
  }

  async deleteSessions(owner: OwnerScope, sessionIds: string[]): Promise<void> {
    this.db.transaction(() => this.deleteSessionsSync(owner, sessionIds))();
  }

  async sessionIdsOf(owner: OwnerScope, projectKey: string, agentId: string): Promise<string[]> {
    return this.sessionIdsOfSync(owner, projectKey, agentId);
  }

  async appendMessage(owner: OwnerScope, message: Omit<AgentMessage, "seq">): Promise<AgentMessage> {
    return this.appendMessageSync(owner, message);
  }

  async listMessages(owner: OwnerScope, sessionId: string): Promise<AgentMessage[]> {
    return this.listMessagesSync(owner, sessionId);
  }

  async moveMessageToTurn(owner: OwnerScope, messageId: string, turnId: string): Promise<void> {
    this.moveMessageToTurnSync(owner, messageId, turnId);
  }

  async insertTurn(owner: OwnerScope, turn: Omit<AgentTurn, "seq">): Promise<AgentTurn> {
    return this.insertTurnSync(owner, turn);
  }

  async finishTurn(owner: OwnerScope, turnId: string, patch: TurnFinishPatch): Promise<void> {
    this.finishTurnSync(owner, turnId, patch);
  }

  async setTurnOutcome(owner: OwnerScope, turnId: string, status: TurnStatus, errorCode: string | null): Promise<void> {
    this.setTurnOutcomeSync(owner, turnId, status, errorCode);
  }

  async setTurnStatus(owner: OwnerScope, turnId: string, status: TurnStatus): Promise<void> {
    this.setTurnStatusSync(owner, turnId, status);
  }

  async getTurn(owner: OwnerScope, turnId: string): Promise<AgentTurn | undefined> {
    return this.getTurnSync(owner, turnId);
  }

  async listTurns(owner: OwnerScope, sessionId: string): Promise<AgentTurn[]> {
    return this.listTurnsSync(owner, sessionId);
  }

  async interruptedTurnIds(owner: OwnerScope): Promise<string[]> {
    return this.interruptedTurnIdsSync(owner);
  }

  async failInterruptedTurns(owner: OwnerScope, now: string): Promise<number> {
    return this.db.transaction(() => this.failInterruptedTurnsSync(owner, now))();
  }

  async insertDelivery(owner: OwnerScope, delivery: AgentDelivery): Promise<void> {
    this.insertDeliverySync(owner, delivery);
  }

  async getDelivery(owner: OwnerScope, turnId: string): Promise<AgentDelivery | undefined> {
    return this.getDeliverySync(owner, turnId);
  }

  async listDeliveries(owner: OwnerScope, sessionId: string): Promise<AgentDelivery[]> {
    return this.listDeliveriesSync(owner, sessionId);
  }

  async updateDelivery(owner: OwnerScope, turnId: string, patch: DeliveryPatch, now: string): Promise<void> {
    this.updateDeliverySync(owner, turnId, patch, now);
  }

  async claimDelivery(
    owner: OwnerScope,
    turnId: string,
    states: string[],
    now: string,
    options: { dueRetry?: boolean } = {},
  ): Promise<AgentDelivery | undefined> {
    return this.claimDeliverySync(owner, turnId, states, now, options);
  }

  async dueDeliveries(owner: OwnerScope, now: string): Promise<AgentDelivery[]> {
    return this.dueDeliveriesSync(owner, now);
  }

  async settleInterruptedDeliveries(owner: OwnerScope, now: string): Promise<string[]> {
    return this.settleInterruptedDeliveriesSync(owner, now);
  }

  async latestUndelivered(owner: OwnerScope, agentId: string, projectKey: string): Promise<AgentDelivery | undefined> {
    return this.latestUndeliveredSync(owner, agentId, projectKey);
  }

  async insertSpan(owner: OwnerScope, span: AgentSpan): Promise<void> {
    this.insertSpanSync(owner, span);
  }

  async listSpansForTurn(owner: OwnerScope, turnId: string): Promise<AgentSpan[]> {
    return this.listSpansForTurnSync(owner, turnId);
  }

  async listSpansForSession(owner: OwnerScope, sessionId: string): Promise<AgentSpan[]> {
    return this.listSpansForSessionSync(owner, sessionId);
  }

  async recordEvalScore(owner: OwnerScope, score: AgentEvalScore): Promise<void> {
    this.recordEvalScoreSync(owner, score);
  }

  async listEvalScores(owner: OwnerScope, sessionId: string): Promise<AgentEvalScore[]> {
    return this.listEvalScoresSync(owner, sessionId);
  }

  async insertApproval(owner: OwnerScope, approval: AgentApproval): Promise<void> {
    this.insertApprovalSync(owner, approval);
  }

  async getPendingApproval(owner: OwnerScope, sessionId: string): Promise<AgentApproval | undefined> {
    return this.getPendingApprovalSync(owner, sessionId);
  }

  async findApprovalByPayload(
    owner: OwnerScope,
    sessionId: string,
    payloadHash: string,
  ): Promise<AgentApproval | undefined> {
    return this.findApprovalByPayloadSync(owner, sessionId, payloadHash);
  }

  async listApprovals(owner: OwnerScope, sessionId: string): Promise<AgentApproval[]> {
    return this.listApprovalsSync(owner, sessionId);
  }

  async listPendingApprovals(
    owner: OwnerScope,
    projectKey: string,
    includeEval = false,
  ): Promise<Array<AgentApproval & { agentId: string }>> {
    return this.listPendingApprovalsSync(owner, projectKey, includeEval);
  }

  async decideApproval(owner: OwnerScope, approvalId: string, patch: ApprovalDecisionPatch): Promise<void> {
    this.decideApprovalSync(owner, approvalId, patch);
  }

  async expireApprovals(owner: OwnerScope, now: string): Promise<Array<{ approvalId: string; sessionId: string }>> {
    return this.db.transaction(() => this.expireApprovalsSync(owner, now))();
  }

  async closePendingApprovalsOfTurn(owner: OwnerScope, turnId: string, now: string): Promise<string[]> {
    return this.db.transaction(() => this.closePendingApprovalsOfTurnSync(owner, turnId, now))();
  }

  async getApproval(owner: OwnerScope, approvalId: string): Promise<AgentApproval | undefined> {
    return this.getApprovalSync(owner, approvalId);
  }

  async markPayloadExecuted(owner: OwnerScope, sessionId: string, payloadHash: string, now: string): Promise<void> {
    this.markPayloadExecutedSync(owner, sessionId, payloadHash, now);
  }

  async hasExecutedPayload(owner: OwnerScope, sessionId: string, payloadHash: string): Promise<boolean> {
    return this.hasExecutedPayloadSync(owner, sessionId, payloadHash);
  }

  async getOutboundState(
    owner: OwnerScope,
    sessionId: string,
    operationKey: string,
  ): Promise<OutboundSendState | undefined> {
    return this.getOutboundStateSync(owner, sessionId, operationKey);
  }

  async setOutboundState(
    owner: OwnerScope,
    sessionId: string,
    operationKey: string,
    state: OutboundSendState,
    now: string,
  ): Promise<void> {
    this.setOutboundStateSync(owner, sessionId, operationKey, state, now);
  }

  async claimOutbound(
    owner: OwnerScope,
    sessionId: string,
    operationKey: string,
    now: string,
  ): Promise<"claimed" | OutboundSendState> {
    return this.db.transaction(() => this.claimOutboundSync(owner, sessionId, operationKey, now))();
  }

  async getScheduleNextRun(owner: OwnerScope, projectKey: string, agentId: string): Promise<string | undefined> {
    return this.getScheduleNextRunSync(owner, projectKey, agentId);
  }

  async setScheduleNextRun(owner: OwnerScope, projectKey: string, agentId: string, nextRunAt: string): Promise<void> {
    this.setScheduleNextRunSync(owner, projectKey, agentId, nextRunAt);
  }

  async claimWebChatSlug(claim: WebChatSlugClaim): Promise<WebChatSlugClaim> {
    this.db
      .prepare(
        `INSERT INTO agent_web_chat_slugs (slug, owner_scope, project_key, agent_id, claimed_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (slug) DO NOTHING`,
      )
      .run(claim.slug, claim.owner.id, claim.projectKey, claim.agentId, claim.claimedAt);
    const held = this.getWebChatSlugClaimSync(claim.slug);
    if (!held) throw new Error("web chat slug claim missing");
    return held;
  }

  async getWebChatSlugClaim(slug: string): Promise<WebChatSlugClaim | undefined> {
    return this.getWebChatSlugClaimSync(slug);
  }

  async releaseWebChatSlug(owner: OwnerScope, projectKey: string, agentId: string, slug: string): Promise<void> {
    this.db
      .prepare(`DELETE FROM agent_web_chat_slugs WHERE slug = ? AND owner_scope = ? AND project_key = ? AND agent_id = ?`)
      .run(slug, owner.id, projectKey, agentId);
  }

  private getWebChatSlugClaimSync(slug: string): WebChatSlugClaim | undefined {
    const row = this.db
      .prepare(`SELECT slug, owner_scope, project_key, agent_id, claimed_at FROM agent_web_chat_slugs WHERE slug = ?`)
      .get(slug) as Row | undefined;
    if (!row) return undefined;
    return { slug: str(row.slug), owner: ownerScope(str(row.owner_scope)), projectKey: str(row.project_key), agentId: str(row.agent_id), claimedAt: str(row.claimed_at) };
  }

  async startTurn(owner: OwnerScope, input: StartTurnInput): Promise<StartedTurn> {
    return this.db.transaction(() => this.startTurnSync(owner, input))();
  }

  async recordApprovalWait(owner: OwnerScope, approval: AgentApproval): Promise<void> {
    this.db.transaction(() => this.recordApprovalWaitSync(owner, approval))();
  }

  async adoptThreadSession(
    owner: OwnerScope,
    projectKey: string,
    previousSessionId: string | null,
    session: AgentSession,
    now: string,
  ): Promise<void> {
    this.db.transaction(() => this.adoptThreadSessionSync(owner, projectKey, previousSessionId, session, now))();
  }

  async pauseTurnForApproval(owner: OwnerScope, turnId: string, sessionId: string, now: string): Promise<void> {
    this.db.transaction(() => this.pauseTurnForApprovalSync(owner, turnId, sessionId, now))();
  }

  async resumeTurnAfterApproval(owner: OwnerScope, turnId: string, sessionId: string, now: string): Promise<void> {
    this.db.transaction(() => this.resumeTurnAfterApprovalSync(owner, turnId, sessionId, now))();
  }

  async commitTurnFinish(owner: OwnerScope, input: CommitTurnFinishInput): Promise<string[]> {
    return this.db.transaction(() => this.commitTurnFinishSync(owner, input))();
  }

  async commitApprovalDecision(owner: OwnerScope, input: CommitApprovalDecisionInput): Promise<void> {
    this.db.transaction(() => this.commitApprovalDecisionSync(owner, input))();
  }

  private listDefinitionsSync(owner: OwnerScope, projectKey: string): AgentDefinitionRow[] {
    return (
      this.db
        .prepare(`SELECT * FROM agent_definitions WHERE owner_scope = ? AND project_key = ? ORDER BY agent_id`)
        .all(owner.id, projectKey) as Row[]
    ).map(toDefinitionRow);
  }

  private getDefinitionSync(owner: OwnerScope, projectKey: string, agentId: string): AgentDefinitionRow | undefined {
    const row = this.db
      .prepare(`SELECT * FROM agent_definitions WHERE owner_scope = ? AND project_key = ? AND agent_id = ?`)
      .get(owner.id, projectKey, agentId) as Row | undefined;
    return row ? toDefinitionRow(row) : undefined;
  }

  private updateDefinitionStateSync(
    owner: OwnerScope,
    projectKey: string,
    agentId: string,
    patch: DefinitionStatePatch,
    now: string,
  ): void {
    const current = this.getDefinitionSync(owner, projectKey, agentId);
    if (!current) return;
    this.db
      .prepare(
        `UPDATE agent_definitions
           SET archived = ?, file_hash = ?, issues_json = ?, updated_at = ?
         WHERE owner_scope = ? AND project_key = ? AND agent_id = ?`,
      )
      .run(
        (patch.archived ?? current.archived) ? 1 : 0,
        patch.fileHash === undefined ? current.fileHash : patch.fileHash,
        JSON.stringify(patch.issues ?? current.issues),
        now,
        owner.id,
        projectKey,
        agentId,
      );
  }

  private appendRevisionSync(owner: OwnerScope, projectKey: string, input: AppendRevisionInput): number {
    const agentId = input.definition.id;
    const existing = this.getDefinitionSync(owner, projectKey, agentId);
    const revision = (existing?.currentRevision ?? 0) + 1;
    this.db
      .prepare(
        `INSERT INTO agent_revisions
           (owner_scope, project_key, agent_id, revision, definition_json, yaml_text, source, author, summary, restored_from, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        owner.id,
        projectKey,
        agentId,
        revision,
        JSON.stringify(input.definition),
        input.yaml,
        input.source,
        input.author ?? null,
        input.summary ?? null,
        input.restoredFrom ?? null,
        input.now,
      );
    if (existing) {
      this.db
        .prepare(
          `UPDATE agent_definitions
             SET current_revision = ?, archived = 0, file_hash = ?, issues_json = '[]', updated_at = ?
           WHERE owner_scope = ? AND project_key = ? AND agent_id = ?`,
        )
        .run(revision, input.fileHash, input.now, owner.id, projectKey, agentId);
    } else {
      this.db
        .prepare(
          `INSERT INTO agent_definitions
             (owner_scope, project_key, agent_id, current_revision, archived, file_hash, issues_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, 0, ?, '[]', ?, ?)`,
        )
        .run(owner.id, projectKey, agentId, revision, input.fileHash, input.now, input.now);
    }
    return revision;
  }

  private recordInvalidNewDefinitionSync(
    owner: OwnerScope,
    projectKey: string,
    agentId: string,
    fileHash: string,
    issues: AgentIssue[],
    now: string,
  ): void {
    this.db
      .prepare(
        `INSERT INTO agent_definitions
           (owner_scope, project_key, agent_id, current_revision, archived, file_hash, issues_json, created_at, updated_at)
         VALUES (?, ?, ?, 0, 0, ?, ?, ?, ?)
         ON CONFLICT (owner_scope, project_key, agent_id) DO UPDATE
           SET file_hash = excluded.file_hash, issues_json = excluded.issues_json, archived = 0,
               updated_at = excluded.updated_at
         WHERE agent_definitions.owner_scope = excluded.owner_scope`,
      )
      .run(owner.id, projectKey, agentId, fileHash, JSON.stringify(issues), now, now);
  }

  private getRevisionSync(
    owner: OwnerScope,
    projectKey: string,
    agentId: string,
    revision: number,
  ): AgentRevision | undefined {
    const row = this.db
      .prepare(
        `SELECT * FROM agent_revisions WHERE owner_scope = ? AND project_key = ? AND agent_id = ? AND revision = ?`,
      )
      .get(owner.id, projectKey, agentId, revision) as Row | undefined;
    return row ? toRevision(row) : undefined;
  }

  private listRevisionsSync(owner: OwnerScope, projectKey: string, agentId: string): AgentRevisionMeta[] {
    return (
      this.db
        .prepare(
          `SELECT agent_id, revision, source, author, summary, restored_from, created_at
             FROM agent_revisions WHERE owner_scope = ? AND project_key = ? AND agent_id = ? ORDER BY revision DESC`,
        )
        .all(owner.id, projectKey, agentId) as Row[]
    ).map(toRevisionMeta);
  }

  private insertSessionSync(owner: OwnerScope, projectKey: string, session: AgentSession): void {
    this.db
      .prepare(
        `INSERT INTO agent_sessions
           (owner_scope, session_id, project_key, agent_id, revision, backend, status, source, source_ref, thread_key, title,
            created_at, updated_at, rolled_from_session_id, current_revision_at_open)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        owner.id,
        session.id,
        projectKey,
        session.agentId,
        session.revision,
        session.backend,
        session.status,
        session.source,
        session.sourceRef,
        session.threadKey,
        session.title,
        session.createdAt,
        session.updatedAt,
        session.rolledFromSessionId ?? null,
        session.currentRevisionAtOpen ?? null,
      );
  }

  private getSessionSync(owner: OwnerScope, sessionId: string): (AgentSession & { projectKey: string }) | undefined {
    const row = this.db
      .prepare(`SELECT * FROM agent_sessions WHERE owner_scope = ? AND session_id = ?`)
      .get(owner.id, sessionId) as Row | undefined;
    return row ? { ...toSession(row), projectKey: str(row.project_key) } : undefined;
  }

  private findSessionByThreadSync(
    owner: OwnerScope,
    projectKey: string,
    agentId: string,
    threadKey: string,
  ): AgentSession | undefined {
    const row = this.db
      .prepare(
        `SELECT * FROM agent_sessions WHERE owner_scope = ? AND project_key = ? AND agent_id = ? AND thread_key = ?`,
      )
      .get(owner.id, projectKey, agentId, threadKey) as Row | undefined;
    return row ? toSession(row) : undefined;
  }

  private clearSessionThreadSync(owner: OwnerScope, sessionId: string, now: string): void {
    this.db
      .prepare(`UPDATE agent_sessions SET thread_key = NULL, updated_at = ? WHERE owner_scope = ? AND session_id = ?`)
      .run(now, owner.id, sessionId);
  }

  private updateSessionSync(owner: OwnerScope, sessionId: string, patch: SessionPatch, now: string): void {
    const sets: string[] = ["updated_at = @now"];
    if (patch.status !== undefined) sets.push("status = @status");
    if (patch.backend !== undefined) sets.push("backend = @backend");
    if (patch.title !== undefined) sets.push("title = @title");
    this.db
      .prepare(
        `UPDATE agent_sessions SET ${sets.join(", ")} WHERE owner_scope = @ownerScope AND session_id = @sessionId`,
      )
      .run({ ...patch, now, sessionId, ownerScope: owner.id });
  }

  private listSessionsSync(
    owner: OwnerScope,
    projectKey: string,
    agentId: string | undefined,
    query: SessionQuery,
  ): { sessions: AgentSessionListItem[]; nextCursor: string | null } {
    const where = ["owner_scope = @ownerScope", "project_key = @projectKey"];
    if (!query.includeEval) where.push(HIDE_EVAL);
    const params: Record<string, unknown> = { ownerScope: owner.id, projectKey, limit: query.limit + 1 };
    if (agentId !== undefined) {
      where.push("agent_id = @agentId");
      params.agentId = agentId;
    }
    if (query.status) {
      where.push("status = @status");
      params.status = query.status;
    }
    if (query.source) {
      where.push("source = @source");
      params.source = query.source;
    }
    if (query.search) {
      where.push(
        `(title LIKE @search ESCAPE '\\' OR session_id LIKE @search ESCAPE '\\'
          OR EXISTS (SELECT 1 FROM agent_messages m
                       WHERE m.owner_scope = agent_sessions.owner_scope AND m.session_id = agent_sessions.session_id
                         AND m.text LIKE @search ESCAPE '\\'))`,
      );
      params.search = `%${query.search.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
    }
    const cursor = query.cursor ? decodeCursor(query.cursor) : undefined;
    if (cursor) {
      where.push("(updated_at < @cursorAt OR (updated_at = @cursorAt AND session_id < @cursorId))");
      params.cursorAt = cursor[0];
      params.cursorId = cursor[1];
    }
    const rows = this.db
      .prepare(
        `SELECT agent_sessions.*,
                (SELECT COUNT(*) FROM agent_turns t
                  WHERE t.owner_scope = agent_sessions.owner_scope AND t.session_id = agent_sessions.session_id) AS turn_count,
                (SELECT COALESCE(SUM(input_tokens), 0) FROM agent_turns t
                  WHERE t.owner_scope = agent_sessions.owner_scope AND t.session_id = agent_sessions.session_id) AS input_tokens,
                (SELECT COALESCE(SUM(output_tokens), 0) FROM agent_turns t
                  WHERE t.owner_scope = agent_sessions.owner_scope AND t.session_id = agent_sessions.session_id) AS output_tokens,
                (SELECT SUM(cost_usd) FROM agent_turns t
                  WHERE t.owner_scope = agent_sessions.owner_scope AND t.session_id = agent_sessions.session_id) AS cost_usd,
                (SELECT status FROM agent_turns t
                  WHERE t.owner_scope = agent_sessions.owner_scope AND t.session_id = agent_sessions.session_id
                  ORDER BY seq DESC LIMIT 1) AS last_turn_status
           FROM agent_sessions WHERE ${where.join(" AND ")}
         ORDER BY updated_at DESC, session_id DESC LIMIT @limit`,
      )
      .all(params) as Row[];
    const sessions = rows.slice(0, query.limit).map((row) => ({
      ...toSession(row),
      turnCount: Number(row.turn_count),
      inputTokens: Number(row.input_tokens),
      outputTokens: Number(row.output_tokens),
      costUsd: numOrNull(row.cost_usd),
      lastTurnStatus: strOrNull(row.last_turn_status) as TurnStatus | null,
    }));
    const last = sessions.at(-1);
    return {
      sessions,
      nextCursor: rows.length > query.limit && last ? encodeCursor(last.updatedAt, last.id) : null,
    };
  }

  private listSessionsForRefSync(
    owner: OwnerScope,
    projectKey: string,
    agentId: string,
    source: string,
    sourceRef: string,
    limit: number,
    includeEval: boolean,
  ): AgentSession[] {
    return (
      this.db
        .prepare(
          `SELECT * FROM agent_sessions
            WHERE owner_scope = ? AND project_key = ? AND agent_id = ? AND source = ? AND source_ref = ?${includeEval ? "" : ` AND ${HIDE_EVAL}`}
            ORDER BY updated_at DESC, session_id DESC LIMIT ?`,
        )
        .all(owner.id, projectKey, agentId, source, sourceRef, limit) as Row[]
    ).map(toSession);
  }

  private sessionStatsSync(
    owner: OwnerScope,
    projectKey: string,
    agentId: string | undefined,
    since: string,
    includeEval: boolean,
  ): SessionStats {
    const agentFilter = (agentId === undefined ? "" : " AND agent_id = @agentId") + (includeEval ? "" : ` AND ${HIDE_EVAL}`);
    const sessionAgentFilter =
      (agentId === undefined ? "" : " AND s.agent_id = @agentId") + (includeEval ? "" : ` AND s.${HIDE_EVAL}`);
    const bind = (extra: Record<string, unknown>) => (agentId === undefined ? extra : { ...extra, agentId });
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS total,
                SUM(CASE WHEN status IN ('running', 'waiting') THEN 1 ELSE 0 END) AS active,
                SUM(CASE WHEN status = 'waiting' THEN 1 ELSE 0 END) AS waiting,
                SUM(CASE WHEN created_at >= @since THEN 1 ELSE 0 END) AS recent,
                MAX(updated_at) AS last_activity
           FROM agent_sessions WHERE owner_scope = @ownerScope AND project_key = @projectKey${agentFilter}`,
      )
      .get(bind({ ownerScope: owner.id, projectKey, since })) as Row;
    const turns = this.db
      .prepare(
        `SELECT SUM(CASE WHEN t.started_at >= @since AND t.status IN ('succeeded', 'failed', 'cancelled') THEN 1 ELSE 0 END) AS finished,
                SUM(CASE WHEN t.started_at >= @since AND t.status = 'succeeded' THEN 1 ELSE 0 END) AS succeeded,
                SUM(CASE WHEN t.started_at >= @since THEN t.cost_usd END) AS cost,
                SUM(t.cost_usd) AS cost_all
           FROM agent_turns t
           JOIN agent_sessions s ON s.session_id = t.session_id AND s.owner_scope = t.owner_scope
          WHERE t.owner_scope = @ownerScope AND s.owner_scope = @ownerScope AND s.project_key = @projectKey${sessionAgentFilter}`,
      )
      .get(bind({ ownerScope: owner.id, projectKey, since })) as Row;
    return {
      total: Number(row.total ?? 0),
      active: Number(row.active ?? 0),
      waiting: Number(row.waiting ?? 0),
      last7Days: Number(row.recent ?? 0),
      lastActivityAt: strOrNull(row.last_activity),
      turnsFinished7d: Number(turns.finished ?? 0),
      turnsSucceeded7d: Number(turns.succeeded ?? 0),
      cost7d: numOrNull(turns.cost),
      costTotal: numOrNull(turns.cost_all),
    };
  }

  private listChildSessionsSync(owner: OwnerScope, parentId: string): AgentSession[] {
    return (
      this.db
        .prepare(
          `WITH RECURSIVE below(session_id) AS (
             SELECT session_id FROM agent_sessions WHERE owner_scope = ? AND source = 'eval' AND source_ref = ?
             UNION
             SELECT s.session_id FROM agent_sessions s
               JOIN below b ON s.source_ref = b.session_id
              WHERE s.owner_scope = ? AND s.source = 'eval'
           )
           SELECT s.* FROM agent_sessions s
             JOIN below b ON b.session_id = s.session_id
            WHERE s.owner_scope = ?
            ORDER BY s.created_at, s.session_id`,
        )
        .all(owner.id, parentId, owner.id, owner.id) as Row[]
    ).map(toSession);
  }

  private listEvalRootSessionsSync(
    owner: OwnerScope,
    filter: { sourceRefs?: string[]; createdBefore?: string },
  ): AgentSession[] {
    const clauses = [
      `owner_scope = ?`,
      `source = 'eval'`,
      `(source_ref IS NULL OR source_ref NOT IN (SELECT session_id FROM agent_sessions WHERE owner_scope = ?))`,
    ];
    const params: unknown[] = [owner.id, owner.id];
    if (filter.sourceRefs) {
      if (filter.sourceRefs.length === 0) return [];
      clauses.push(`source_ref IN (${filter.sourceRefs.map(() => "?").join(", ")})`);
      params.push(...filter.sourceRefs);
    }
    if (filter.createdBefore) {
      clauses.push(`created_at < ?`);
      params.push(filter.createdBefore);
    }
    return (
      this.db.prepare(`SELECT * FROM agent_sessions WHERE ${clauses.join(" AND ")} ORDER BY created_at, session_id`).all(...params) as Row[]
    ).map(toSession);
  }

  private deleteSessionsSync(owner: OwnerScope, sessionIds: string[]): void {
    const remove = this.db.prepare(
      `DELETE FROM agent_sessions WHERE owner_scope = ? AND session_id = ? AND source = 'eval'`,
    );
    for (const sessionId of sessionIds) remove.run(owner.id, sessionId);
  }

  private sessionIdsOfSync(owner: OwnerScope, projectKey: string, agentId: string): string[] {
    return (
      this.db
        .prepare(`SELECT session_id FROM agent_sessions WHERE owner_scope = ? AND project_key = ? AND agent_id = ?`)
        .all(owner.id, projectKey, agentId) as Row[]
    ).map((row) => str(row.session_id));
  }

  private appendMessageSync(owner: OwnerScope, message: Omit<AgentMessage, "seq">): AgentMessage {
    const seq = Number(
      (
        this.db
          .prepare(`SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM agent_messages WHERE owner_scope = ? AND session_id = ?`)
          .get(owner.id, message.sessionId) as Row
      ).next,
    );
    this.db
      .prepare(
        `INSERT INTO agent_messages (owner_scope, message_id, session_id, seq, turn_id, role, author, text, parts_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        owner.id,
        message.id,
        message.sessionId,
        seq,
        message.turnId,
        message.role,
        message.author,
        message.text,
        message.parts && message.parts.length > 0 ? JSON.stringify(message.parts) : null,
        message.createdAt,
      );
    return { ...message, seq };
  }

  private listMessagesSync(owner: OwnerScope, sessionId: string): AgentMessage[] {
    return (
      this.db
        .prepare(`SELECT * FROM agent_messages WHERE owner_scope = ? AND session_id = ? ORDER BY seq`)
        .all(owner.id, sessionId) as Row[]
    ).map(toMessage);
  }

  private moveMessageToTurnSync(owner: OwnerScope, messageId: string, turnId: string): void {
    this.db
      .prepare(`UPDATE agent_messages SET turn_id = ? WHERE owner_scope = ? AND message_id = ?`)
      .run(turnId, owner.id, messageId);
  }

  private insertTurnSync(owner: OwnerScope, turn: Omit<AgentTurn, "seq">): AgentTurn {
    const seq = Number(
      (
        this.db
          .prepare(`SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM agent_turns WHERE owner_scope = ? AND session_id = ?`)
          .get(owner.id, turn.sessionId) as Row
      ).next,
    );
    this.db
      .prepare(
        `INSERT INTO agent_turns
           (owner_scope, turn_id, session_id, seq, revision, trace_id, status, error_code, input_tokens, output_tokens, cost_usd,
            started_at, ended_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        owner.id,
        turn.id,
        turn.sessionId,
        seq,
        turn.revision,
        turn.traceId,
        turn.status,
        turn.errorCode,
        turn.inputTokens,
        turn.outputTokens,
        turn.costUsd,
        turn.startedAt,
        turn.endedAt,
      );
    return { ...turn, seq };
  }

  private finishTurnSync(owner: OwnerScope, turnId: string, patch: TurnFinishPatch): void {
    this.db
      .prepare(
        `UPDATE agent_turns
            SET status = @status, error_code = @errorCode, error_message = @errorMessage, input_tokens = @inputTokens,
                output_tokens = @outputTokens, cost_usd = @costUsd, ended_at = @endedAt
          WHERE owner_scope = @ownerScope AND turn_id = @turnId`,
      )
      .run({ ...patch, errorMessage: patch.errorMessage ?? null, turnId, ownerScope: owner.id });
  }

  private setTurnOutcomeSync(owner: OwnerScope, turnId: string, status: TurnStatus, errorCode: string | null): void {
    this.db
      .prepare(`UPDATE agent_turns SET status = ?, error_code = ? WHERE owner_scope = ? AND turn_id = ?`)
      .run(status, errorCode, owner.id, turnId);
  }

  private insertDeliverySync(owner: OwnerScope, delivery: AgentDelivery): void {
    this.db
      .prepare(
        `INSERT INTO agent_deliveries
           (owner_scope, turn_id, session_id, connection_id, provider, reply_to, text, state, attempts, error_code, error_message, retryable, next_attempt_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        owner.id,
        delivery.turnId,
        delivery.sessionId,
        delivery.connectionId,
        delivery.provider,
        delivery.replyTo,
        delivery.text,
        delivery.state,
        delivery.attempts,
        delivery.errorCode,
        delivery.errorMessage,
        delivery.retryable ? 1 : 0,
        delivery.nextAttemptAt,
        delivery.createdAt,
        delivery.updatedAt,
      );
  }

  private getDeliverySync(owner: OwnerScope, turnId: string): AgentDelivery | undefined {
    const row = this.db
      .prepare(`SELECT * FROM agent_deliveries WHERE owner_scope = ? AND turn_id = ?`)
      .get(owner.id, turnId) as Row | undefined;
    return row ? toDelivery(row) : undefined;
  }

  private listDeliveriesSync(owner: OwnerScope, sessionId: string): AgentDelivery[] {
    return (
      this.db
        .prepare(`SELECT * FROM agent_deliveries WHERE owner_scope = ? AND session_id = ? ORDER BY created_at`)
        .all(owner.id, sessionId) as Row[]
    ).map(toDelivery);
  }

  private updateDeliverySync(owner: OwnerScope, turnId: string, patch: DeliveryPatch, now: string): void {
    const current = this.getDeliverySync(owner, turnId);
    if (!current) return;
    const next = { ...current, ...patch };
    this.db
      .prepare(
        `UPDATE agent_deliveries
            SET state = ?, attempts = ?, error_code = ?, error_message = ?, retryable = ?, next_attempt_at = ?, updated_at = ?
          WHERE owner_scope = ? AND turn_id = ?`,
      )
      .run(
        next.state,
        next.attempts,
        next.errorCode,
        next.errorMessage,
        next.retryable ? 1 : 0,
        next.nextAttemptAt,
        now,
        owner.id,
        turnId,
      );
  }

  private claimDeliverySync(
    owner: OwnerScope,
    turnId: string,
    states: string[],
    now: string,
    options: { dueRetry?: boolean },
  ): AgentDelivery | undefined {
    const placeholders = states.map(() => "?").join(", ");
    const due = options.dueRetry ? " AND retryable = 1 AND next_attempt_at IS NOT NULL AND next_attempt_at <= ?" : "";
    const result = this.db
      .prepare(
        `UPDATE agent_deliveries
            SET state = 'sending', attempts = attempts + 1, error_code = NULL, error_message = NULL,
                retryable = 0, next_attempt_at = NULL, updated_at = ?
          WHERE owner_scope = ? AND turn_id = ? AND state IN (${placeholders})${due}`,
      )
      .run(now, owner.id, turnId, ...states, ...(options.dueRetry ? [now] : []));
    return result.changes === 1 ? this.getDeliverySync(owner, turnId) : undefined;
  }

  private dueDeliveriesSync(owner: OwnerScope, now: string): AgentDelivery[] {
    return (
      this.db
        .prepare(
          `SELECT * FROM agent_deliveries
            WHERE owner_scope = ? AND state = 'failed' AND retryable = 1 AND next_attempt_at IS NOT NULL AND next_attempt_at <= ?
            ORDER BY next_attempt_at`,
        )
        .all(owner.id, now) as Row[]
    ).map(toDelivery);
  }

  private settleInterruptedDeliveriesSync(owner: OwnerScope, now: string): string[] {
    const ids = (
      this.db.prepare(`SELECT turn_id FROM agent_deliveries WHERE owner_scope = ? AND state = 'sending'`).all(owner.id) as Row[]
    ).map((row) => str(row.turn_id));
    this.db
      .prepare(
        `UPDATE agent_deliveries
            SET state = 'unknown', error_code = 'CHANNEL_SEND_OUTCOME_UNKNOWN',
                error_message = 'The Host restarted while the reply was being sent',
                retryable = 0, next_attempt_at = NULL, updated_at = ?
          WHERE owner_scope = ? AND state = 'sending'`,
      )
      .run(now, owner.id);
    return ids;
  }

  private latestUndeliveredSync(owner: OwnerScope, agentId: string, projectKey: string): AgentDelivery | undefined {
    const row = this.db
      .prepare(
        `SELECT d.* FROM agent_deliveries d
           JOIN agent_sessions s ON s.session_id = d.session_id AND s.owner_scope = d.owner_scope
          WHERE d.owner_scope = ? AND s.owner_scope = ? AND s.project_key = ? AND s.agent_id = ?
            AND d.state IN ('failed', 'unknown')
          ORDER BY d.updated_at DESC LIMIT 1`,
      )
      .get(owner.id, owner.id, projectKey, agentId) as Row | undefined;
    return row ? toDelivery(row) : undefined;
  }

  private setTurnStatusSync(owner: OwnerScope, turnId: string, status: TurnStatus): void {
    this.db.prepare(`UPDATE agent_turns SET status = ? WHERE owner_scope = ? AND turn_id = ?`).run(status, owner.id, turnId);
  }

  private getTurnSync(owner: OwnerScope, turnId: string): AgentTurn | undefined {
    const row = this.db
      .prepare(`SELECT * FROM agent_turns WHERE owner_scope = ? AND turn_id = ?`)
      .get(owner.id, turnId) as Row | undefined;
    return row ? toTurn(row) : undefined;
  }

  private listTurnsSync(owner: OwnerScope, sessionId: string): AgentTurn[] {
    return (
      this.db
        .prepare(`SELECT * FROM agent_turns WHERE owner_scope = ? AND session_id = ? ORDER BY seq`)
        .all(owner.id, sessionId) as Row[]
    ).map(toTurn);
  }

  private interruptedTurnIdsSync(owner: OwnerScope): string[] {
    return (
      this.db
        .prepare(`SELECT turn_id FROM agent_turns WHERE owner_scope = ? AND status IN ('running', 'waiting')`)
        .all(owner.id) as Row[]
    ).map((row) => str(row.turn_id));
  }

  private failInterruptedTurnsSync(owner: OwnerScope, now: string): number {
    const result = this.db
      .prepare(
        `UPDATE agent_turns SET status = 'failed', error_code = 'agent.host_restarted', ended_at = ?
          WHERE owner_scope = ? AND status IN ('running', 'waiting')`,
      )
      .run(now, owner.id);
    this.db
      .prepare(
        `UPDATE agent_sessions SET status = 'open', updated_at = ? WHERE owner_scope = ? AND status IN ('running', 'waiting')`,
      )
      .run(now, owner.id);
    this.db.prepare(`UPDATE agent_approvals SET status = 'expired' WHERE owner_scope = ? AND status = 'pending'`).run(owner.id);
    return result.changes;
  }

  private insertSpanSync(owner: OwnerScope, span: AgentSpan): void {
    this.db
      .prepare(
        `INSERT INTO agent_spans
           (owner_scope, span_id, turn_id, parent_span_id, name, kind, status, started_at, ended_at, duration_ms,
            input_tokens, output_tokens, attributes_json, input_text, output_text)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        owner.id,
        span.id,
        span.turnId,
        span.parentSpanId,
        span.name,
        span.kind,
        span.status,
        span.startedAt,
        span.endedAt,
        span.durationMs,
        span.inputTokens,
        span.outputTokens,
        JSON.stringify(span.attributes),
        span.inputText,
        span.outputText,
      );
  }

  private listSpansForTurnSync(owner: OwnerScope, turnId: string): AgentSpan[] {
    return (
      this.db
        .prepare(`SELECT * FROM agent_spans WHERE owner_scope = ? AND turn_id = ? ORDER BY started_at, span_id`)
        .all(owner.id, turnId) as Row[]
    ).map(toSpan);
  }

  private listSpansForSessionSync(owner: OwnerScope, sessionId: string): AgentSpan[] {
    return (
      this.db
        .prepare(
          `SELECT s.* FROM agent_spans s
             JOIN agent_turns t ON t.turn_id = s.turn_id AND t.owner_scope = s.owner_scope
            WHERE s.owner_scope = ? AND t.owner_scope = ? AND t.session_id = ?
            ORDER BY t.seq, s.started_at, s.span_id`,
        )
        .all(owner.id, owner.id, sessionId) as Row[]
    ).map(toSpan);
  }

  private recordEvalScoreSync(owner: OwnerScope, score: AgentEvalScore): void {
    this.db
      .prepare(
        `INSERT INTO agent_eval_scores (owner_scope, turn_id, metric, score, recorded_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (turn_id, metric) DO UPDATE SET score = excluded.score, recorded_at = excluded.recorded_at
         WHERE agent_eval_scores.owner_scope = excluded.owner_scope`,
      )
      .run(owner.id, score.turnId, score.metric, score.score, score.recordedAt);
  }

  private listEvalScoresSync(owner: OwnerScope, sessionId: string): AgentEvalScore[] {
    return (
      this.db
        .prepare(
          `SELECT e.* FROM agent_eval_scores e
             JOIN agent_turns t ON t.turn_id = e.turn_id AND t.owner_scope = e.owner_scope
            WHERE e.owner_scope = ? AND t.owner_scope = ? AND t.session_id = ?
            ORDER BY t.seq`,
        )
        .all(owner.id, owner.id, sessionId) as Row[]
    ).map((row) => ({
      turnId: str(row.turn_id),
      metric: str(row.metric),
      score: Number(row.score),
      recordedAt: str(row.recorded_at),
    }));
  }

  private insertApprovalSync(owner: OwnerScope, approval: AgentApproval): void {
    this.db
      .prepare(
        `INSERT INTO agent_approvals
           (owner_scope, approval_id, session_id, turn_id, tool, payload_json, payload_hash, status, created_at, expires_at,
            decided_at, actor_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        owner.id,
        approval.id,
        approval.sessionId,
        approval.turnId,
        approval.tool,
        JSON.stringify(approval.payload),
        approval.payloadHash,
        approval.status,
        approval.createdAt,
        approval.expiresAt,
        approval.decidedAt,
        approval.actor ? JSON.stringify(approval.actor) : null,
      );
  }

  private getPendingApprovalSync(owner: OwnerScope, sessionId: string): AgentApproval | undefined {
    const row = this.db
      .prepare(`SELECT * FROM agent_approvals WHERE owner_scope = ? AND session_id = ? AND status = 'pending'`)
      .get(owner.id, sessionId) as Row | undefined;
    return row ? toApproval(row) : undefined;
  }

  private findApprovalByPayloadSync(owner: OwnerScope, sessionId: string, payloadHash: string): AgentApproval | undefined {
    const row = this.db
      .prepare(
        `SELECT * FROM agent_approvals
          WHERE owner_scope = ? AND session_id = ? AND payload_hash = ?
          ORDER BY created_at DESC LIMIT 1`,
      )
      .get(owner.id, sessionId, payloadHash) as Row | undefined;
    return row ? toApproval(row) : undefined;
  }

  private listApprovalsSync(owner: OwnerScope, sessionId: string): AgentApproval[] {
    return (
      this.db
        .prepare(`SELECT * FROM agent_approvals WHERE owner_scope = ? AND session_id = ? ORDER BY created_at`)
        .all(owner.id, sessionId) as Row[]
    ).map(toApproval);
  }

  private listPendingApprovalsSync(
    owner: OwnerScope,
    projectKey: string,
    includeEval: boolean,
  ): Array<AgentApproval & { agentId: string }> {
    return (
      this.db
        .prepare(
          `SELECT a.*, s.agent_id FROM agent_approvals a
             JOIN agent_sessions s ON s.session_id = a.session_id AND s.owner_scope = a.owner_scope
            WHERE a.owner_scope = ? AND s.owner_scope = ? AND s.project_key = ? AND a.status = 'pending'${includeEval ? "" : ` AND s.${HIDE_EVAL}`}
            ORDER BY a.created_at`,
        )
        .all(owner.id, owner.id, projectKey) as Row[]
    ).map((row) => ({ ...toApproval(row), agentId: str(row.agent_id) }));
  }

  private decideApprovalSync(owner: OwnerScope, approvalId: string, patch: ApprovalDecisionPatch): void {
    this.db
      .prepare(
        `UPDATE agent_approvals SET status = ?, decided_at = ?, actor_json = ?
          WHERE owner_scope = ? AND approval_id = ? AND status = 'pending'`,
      )
      .run(patch.status, patch.decidedAt, patch.actor ? JSON.stringify(patch.actor) : null, owner.id, approvalId);
  }

  private expireApprovalsSync(owner: OwnerScope, now: string): Array<{ approvalId: string; sessionId: string }> {
    const rows = this.db
      .prepare(
        `SELECT approval_id, session_id FROM agent_approvals
          WHERE owner_scope = ? AND status = 'pending' AND expires_at <= ?`,
      )
      .all(owner.id, now) as Row[];
    for (const row of rows) {
      this.decideApprovalSync(owner, str(row.approval_id), { status: "expired", decidedAt: now, actor: null });
    }
    return rows.map((row) => ({ approvalId: str(row.approval_id), sessionId: str(row.session_id) }));
  }

  private closePendingApprovalsOfTurnSync(owner: OwnerScope, turnId: string, now: string): string[] {
    const rows = this.db
      .prepare(`SELECT approval_id FROM agent_approvals WHERE owner_scope = ? AND turn_id = ? AND status = 'pending'`)
      .all(owner.id, turnId) as Row[];
    for (const row of rows) {
      this.decideApprovalSync(owner, str(row.approval_id), { status: "expired", decidedAt: now, actor: null });
    }
    return rows.map((row) => str(row.approval_id));
  }

  private getApprovalSync(owner: OwnerScope, approvalId: string): AgentApproval | undefined {
    const row = this.db
      .prepare(`SELECT * FROM agent_approvals WHERE owner_scope = ? AND approval_id = ?`)
      .get(owner.id, approvalId) as Row | undefined;
    return row ? toApproval(row) : undefined;
  }

  private markPayloadExecutedSync(owner: OwnerScope, sessionId: string, payloadHash: string, now: string): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO agent_executed_payloads (owner_scope, session_id, payload_hash, executed_at) VALUES (?, ?, ?, ?)`,
      )
      .run(owner.id, sessionId, payloadHash, now);
  }

  private hasExecutedPayloadSync(owner: OwnerScope, sessionId: string, payloadHash: string): boolean {
    return (
      this.db
        .prepare(`SELECT 1 FROM agent_executed_payloads WHERE owner_scope = ? AND session_id = ? AND payload_hash = ?`)
        .get(owner.id, sessionId, payloadHash) !== undefined
    );
  }

  private getOutboundStateSync(
    owner: OwnerScope,
    sessionId: string,
    operationKey: string,
  ): OutboundSendState | undefined {
    const row = this.db
      .prepare(`SELECT state FROM agent_outbound_sends WHERE owner_scope = ? AND session_id = ? AND operation_key = ?`)
      .get(owner.id, sessionId, operationKey) as Row | undefined;
    return row ? (str(row.state) as OutboundSendState) : undefined;
  }

  private setOutboundStateSync(
    owner: OwnerScope,
    sessionId: string,
    operationKey: string,
    state: OutboundSendState,
    now: string,
  ): void {
    this.db
      .prepare(
        `INSERT INTO agent_outbound_sends (owner_scope, session_id, operation_key, state, updated_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (session_id, operation_key) DO UPDATE SET state = excluded.state, updated_at = excluded.updated_at
         WHERE agent_outbound_sends.owner_scope = excluded.owner_scope`,
      )
      .run(owner.id, sessionId, operationKey, state, now);
  }

  private claimOutboundSync(
    owner: OwnerScope,
    sessionId: string,
    operationKey: string,
    now: string,
  ): "claimed" | OutboundSendState {
    const inserted = this.db
      .prepare(
        `INSERT INTO agent_outbound_sends (owner_scope, session_id, operation_key, state, updated_at)
         VALUES (?, ?, ?, 'unknown', ?)
         ON CONFLICT (session_id, operation_key) DO NOTHING`,
      )
      .run(owner.id, sessionId, operationKey, now);
    if (inserted.changes === 1) return "claimed";
    const state = this.getOutboundStateSync(owner, sessionId, operationKey);
    if (!state) throw new Error("outbound claim missing");
    return state;
  }

  private getScheduleNextRunSync(owner: OwnerScope, projectKey: string, agentId: string): string | undefined {
    const row = this.db
      .prepare(`SELECT next_run_at FROM agent_schedules WHERE owner_scope = ? AND project_key = ? AND agent_id = ?`)
      .get(owner.id, projectKey, agentId) as Row | undefined;
    return row ? str(row.next_run_at) : undefined;
  }

  private setScheduleNextRunSync(owner: OwnerScope, projectKey: string, agentId: string, nextRunAt: string): void {
    this.db
      .prepare(
        `INSERT INTO agent_schedules (owner_scope, project_key, agent_id, next_run_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (owner_scope, project_key, agent_id) DO UPDATE SET next_run_at = excluded.next_run_at
         WHERE agent_schedules.owner_scope = excluded.owner_scope`,
      )
      .run(owner.id, projectKey, agentId, nextRunAt);
  }

  private startTurnSync(owner: OwnerScope, input: StartTurnInput): StartedTurn {
    if (input.resumeTurnId) {
      const prior = this.getTurnSync(owner, input.resumeTurnId);
      if (prior && prior.sessionId === input.sessionId && prior.status === "running") {
        const messages = this.listMessagesSync(owner, input.sessionId);
        const userMessage = messages.find((message) => message.turnId === prior.id && message.role === "user");
        if (userMessage) {
          this.updateSessionSync(owner, input.sessionId, { status: "running" }, input.now);
          return {
            session: requireSession(this.getSessionSync(owner, input.sessionId)),
            turn: prior,
            history: messages.filter((message) => message.id !== userMessage.id),
            userMessage,
          };
        }
      }
    }
    const messages = this.listMessagesSync(owner, input.sessionId);
    const retried = input.resumeTurnId
      ? messages.find((message) => message.turnId === input.resumeTurnId && message.role === "user")
      : undefined;
    const own = messages.filter((message) => message.id !== retried?.id);
    const current = this.getSessionSync(owner, input.sessionId);
    const carried =
      own.length === 0 && current?.rolledFromSessionId !== undefined && input.allowCarriedHistory
        ? this.listMessagesSync(owner, current.rolledFromSessionId).slice(-input.carryLimit)
        : [];
    const history = [...carried, ...own];
    const turn = this.insertTurnSync(owner, {
      id: input.turnId,
      sessionId: input.sessionId,
      revision: input.revision,
      traceId: input.traceId,
      status: "running",
      errorCode: null,
      inputTokens: null,
      outputTokens: null,
      costUsd: null,
      startedAt: input.now,
      endedAt: null,
    });
    let userMessage: AgentMessage;
    if (retried) {
      this.moveMessageToTurnSync(owner, retried.id, turn.id);
      userMessage = { ...retried, turnId: turn.id };
    } else {
      userMessage = this.appendMessageSync(owner, {
        id: input.messageId,
        sessionId: input.sessionId,
        turnId: turn.id,
        role: "user",
        author: input.author,
        text: input.text,
        createdAt: input.now,
      });
    }
    this.updateSessionSync(
      owner,
      input.sessionId,
      { status: "running", ...(input.title !== null ? { title: input.title } : {}) },
      input.now,
    );
    return {
      session: requireSession(this.getSessionSync(owner, input.sessionId)),
      turn,
      history,
      userMessage,
    };
  }

  private recordApprovalWaitSync(owner: OwnerScope, approval: AgentApproval): void {
    this.insertApprovalSync(owner, approval);
    this.updateSessionSync(owner, approval.sessionId, { status: "waiting" }, approval.createdAt);
  }

  private adoptThreadSessionSync(
    owner: OwnerScope,
    projectKey: string,
    previousSessionId: string | null,
    session: AgentSession,
    now: string,
  ): void {
    if (previousSessionId !== null) this.clearSessionThreadSync(owner, previousSessionId, now);
    this.insertSessionSync(owner, projectKey, session);
  }

  private pauseTurnForApprovalSync(owner: OwnerScope, turnId: string, sessionId: string, now: string): void {
    this.setTurnStatusSync(owner, turnId, "waiting");
    this.updateSessionSync(owner, sessionId, { status: "waiting" }, now);
  }

  private resumeTurnAfterApprovalSync(owner: OwnerScope, turnId: string, sessionId: string, now: string): void {
    this.setTurnStatusSync(owner, turnId, "running");
    this.updateSessionSync(owner, sessionId, { status: "running" }, now);
  }

  private commitTurnFinishSync(owner: OwnerScope, input: CommitTurnFinishInput): string[] {
    const assistant = input.assistant;
    if (assistant && (assistant.text.length > 0 || (assistant.parts?.length ?? 0) > 0)) {
      this.appendMessageSync(owner, {
        ...assistant,
        sessionId: input.sessionId,
        turnId: input.turnId,
        role: "assistant",
      });
    }
    this.finishTurnSync(owner, input.turnId, input.outcome);
    for (const score of input.evalScores ?? []) {
      this.recordEvalScoreSync(owner, {
        turnId: input.turnId,
        metric: score.metric,
        score: score.score,
        recordedAt: input.now,
      });
    }
    const closed = this.closePendingApprovalsOfTurnSync(owner, input.turnId, input.now);
    this.updateSessionSync(owner, input.sessionId, { status: input.sessionStatus }, input.now);
    return closed;
  }

  private commitApprovalDecisionSync(owner: OwnerScope, input: CommitApprovalDecisionInput): void {
    this.decideApprovalSync(owner, input.approvalId, {
      status: input.status,
      decidedAt: input.decidedAt,
      actor: input.actor,
    });
    if (input.markExecuted) this.markPayloadExecutedSync(owner, input.sessionId, input.payloadHash, input.decidedAt);
    this.updateSessionSync(owner, input.sessionId, { status: "open" }, input.decidedAt);
  }
}
