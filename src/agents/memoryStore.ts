import { agentDefinitionSchema, type AgentDefinition } from "../config/loadAgent.js";
import { ownerScope, type OwnerScope } from "../owner/ownerScope.js";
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
  OutboundSendState,
  SessionQuery,
  SessionStats,
  TurnStatus,
} from "./store.js";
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
} from "./storePort.js";

type DefinitionRecord = { ownerId: string; projectKey: string; row: AgentDefinitionRow };
type RevisionRecord = { ownerId: string; projectKey: string; revision: AgentRevision };
type SessionRecord = { ownerId: string; projectKey: string; session: AgentSession };
type MessageRecord = { ownerId: string; message: AgentMessage };
type TurnRecord = { ownerId: string; turn: AgentTurn };
type SpanRecord = { ownerId: string; span: AgentSpan };
type ScoreRecord = { ownerId: string; score: AgentEvalScore };
type ApprovalRecord = { ownerId: string; approval: AgentApproval };
type DeliveryRecord = { ownerId: string; delivery: AgentDelivery };
type ExecutedRecord = { ownerId: string; sessionId: string; payloadHash: string; executedAt: string };
type OutboundRecord = {
  ownerId: string;
  sessionId: string;
  operationKey: string;
  state: OutboundSendState;
  updatedAt: string;
};
type ScheduleRecord = { ownerId: string; projectKey: string; agentId: string; nextRunAt: string };

type SlugClaimRecord = { slug: string; ownerId: string; projectKey: string; agentId: string; claimedAt: string };

type State = {
  definitions: DefinitionRecord[];
  revisions: RevisionRecord[];
  sessions: SessionRecord[];
  messages: MessageRecord[];
  turns: TurnRecord[];
  spans: SpanRecord[];
  scores: ScoreRecord[];
  approvals: ApprovalRecord[];
  deliveries: DeliveryRecord[];
  executed: ExecutedRecord[];
  outbound: OutboundRecord[];
  schedules: ScheduleRecord[];
  slugClaims: SlugClaimRecord[];
};

const TERMINAL_TURN: ReadonlySet<TurnStatus> = new Set(["succeeded", "failed", "cancelled"]);

function emptyState(): State {
  return {
    definitions: [],
    revisions: [],
    sessions: [],
    messages: [],
    turns: [],
    spans: [],
    scores: [],
    approvals: [],
    deliveries: [],
    executed: [],
    outbound: [],
    schedules: [],
    slugClaims: [],
  };
}

function slugClaimOf(record: SlugClaimRecord): WebChatSlugClaim {
  return { slug: record.slug, owner: ownerScope(record.ownerId), projectKey: record.projectKey, agentId: record.agentId, claimedAt: record.claimedAt };
}

function copy<T>(value: T): T {
  return structuredClone(value);
}

function unique(constraint: string): Error {
  return new Error(`UNIQUE constraint failed: ${constraint}`);
}

function foreignKey(): Error {
  return new Error("FOREIGN KEY constraint failed");
}

function nextSeq(seqs: number[]): number {
  return seqs.reduce((max, seq) => Math.max(max, seq), 0) + 1;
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

/** SQLite `LIKE ... ESCAPE '\\'`: `%` and `_` are literals once escaped, and the match is ASCII-case-insensitive. */
function like(pattern: string, value: string | null): boolean {
  if (value === null) return false;
  let source = "";
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index]!;
    if (char === "\\") {
      const escaped = pattern[index + 1];
      if (escaped === undefined) {
        source += "\\\\";
        continue;
      }
      source += escaped.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      index += 1;
      continue;
    }
    if (char === "%") source += "[\\s\\S]*";
    else if (char === "_") source += "[\\s\\S]";
    else source += char.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${source}$`, "i").test(value);
}

function searchPattern(search: string): string {
  return `%${search.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
}

function byUpdatedDesc(a: AgentSession, b: AgentSession): number {
  if (a.updatedAt !== b.updatedAt) return a.updatedAt < b.updatedAt ? 1 : -1;
  if (a.id !== b.id) return a.id < b.id ? 1 : -1;
  return 0;
}

function olderThanCursor(session: AgentSession, updatedAt: string, sessionId: string): boolean {
  return session.updatedAt < updatedAt || (session.updatedAt === updatedAt && session.id < sessionId);
}

function compareId(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function withCurrentDefaults(stored: AgentDefinition): AgentDefinition {
  const parsed = agentDefinitionSchema.safeParse(stored);
  return parsed.success ? parsed.data : stored;
}

function storedMessage(message: Omit<AgentMessage, "seq">, seq: number): AgentMessage {
  const { parts, ...rest } = message;
  return {
    ...rest,
    seq,
    ...(parts && parts.length > 0 ? { parts: copy(parts) } : {}),
  };
}

export class MemoryAgentStore implements AgentStorePort {
  private state: State = emptyState();

  private atomic<T>(work: () => T): T {
    const saved = copy(this.state);
    try {
      return work();
    } catch (error) {
      this.state = saved;
      throw error;
    }
  }

  async listDefinitions(owner: OwnerScope, projectKey: string): Promise<AgentDefinitionRow[]> {
    return this.state.definitions
      .filter((row) => row.ownerId === owner.id && row.projectKey === projectKey)
      .sort((a, b) => compareId(a.row.agentId, b.row.agentId))
      .map((row) => copy(row.row));
  }

  async getDefinition(owner: OwnerScope, projectKey: string, agentId: string): Promise<AgentDefinitionRow | undefined> {
    const row = this.definitionOf(owner, projectKey, agentId);
    return row ? copy(row.row) : undefined;
  }

  async updateDefinitionState(
    owner: OwnerScope,
    projectKey: string,
    agentId: string,
    patch: DefinitionStatePatch,
    now: string,
  ): Promise<void> {
    const row = this.definitionOf(owner, projectKey, agentId);
    if (!row) return;
    row.row = {
      ...row.row,
      archived: patch.archived ?? row.row.archived,
      fileHash: patch.fileHash === undefined ? row.row.fileHash : patch.fileHash,
      issues: copy(patch.issues ?? row.row.issues),
      updatedAt: now,
    };
  }

  async appendRevision(owner: OwnerScope, projectKey: string, input: AppendRevisionInput): Promise<number> {
    return this.atomic(() => this.appendRevisionBody(owner, projectKey, input));
  }

  async recordInvalidNewDefinition(
    owner: OwnerScope,
    projectKey: string,
    agentId: string,
    fileHash: string,
    issues: AgentDefinitionRow["issues"],
    now: string,
  ): Promise<void> {
    const existing = this.definitionOf(owner, projectKey, agentId);
    if (existing) {
      existing.row = {
        ...existing.row,
        archived: false,
        fileHash,
        issues: copy(issues),
        updatedAt: now,
      };
      return;
    }
    this.state.definitions.push({
      ownerId: owner.id,
      projectKey,
      row: {
        agentId,
        currentRevision: 0,
        archived: false,
        fileHash,
        issues: copy(issues),
        createdAt: now,
        updatedAt: now,
      },
    });
  }

  async getRevision(
    owner: OwnerScope,
    projectKey: string,
    agentId: string,
    revision: number,
  ): Promise<AgentRevision | undefined> {
    const row = this.revisionOf(owner, projectKey, agentId, revision);
    if (!row) return undefined;
    return { ...copy(row.revision), definition: withCurrentDefaults(row.revision.definition) };
  }

  async listRevisions(owner: OwnerScope, projectKey: string, agentId: string): Promise<AgentRevisionMeta[]> {
    return this.state.revisions
      .filter((row) => row.ownerId === owner.id && row.projectKey === projectKey && row.revision.agentId === agentId)
      .sort((a, b) => b.revision.revision - a.revision.revision)
      .map((row) => this.revisionMeta(row.revision));
  }

  async insertSession(owner: OwnerScope, projectKey: string, session: AgentSession): Promise<void> {
    this.insertSessionBody(owner, projectKey, session);
  }

  async getSession(owner: OwnerScope, sessionId: string): Promise<(AgentSession & { projectKey: string }) | undefined> {
    return this.getSessionBody(owner, sessionId);
  }

  async findSessionByThread(
    owner: OwnerScope,
    projectKey: string,
    agentId: string,
    threadKey: string,
  ): Promise<AgentSession | undefined> {
    const row = this.state.sessions.find(
      (item) =>
        item.ownerId === owner.id &&
        item.projectKey === projectKey &&
        item.session.agentId === agentId &&
        item.session.threadKey === threadKey,
    );
    return row ? copy(row.session) : undefined;
  }

  async clearSessionThread(owner: OwnerScope, sessionId: string, now: string): Promise<void> {
    this.clearSessionThreadBody(owner, sessionId, now);
  }

  async updateSession(owner: OwnerScope, sessionId: string, patch: SessionPatch, now: string): Promise<void> {
    this.updateSessionBody(owner, sessionId, patch, now);
  }

  async listSessions(
    owner: OwnerScope,
    projectKey: string,
    agentId: string | undefined,
    query: SessionQuery,
  ): Promise<{ sessions: AgentSessionListItem[]; nextCursor: string | null }> {
    const pattern = query.search ? searchPattern(query.search) : undefined;
    const cursor = query.cursor ? decodeCursor(query.cursor) : undefined;
    const matched = this.state.sessions
      .filter((row) => {
        if (row.ownerId !== owner.id || row.projectKey !== projectKey) return false;
        if (agentId !== undefined && row.session.agentId !== agentId) return false;
        if (!query.includeEval && row.session.source === "eval") return false;
        if (query.status && row.session.status !== query.status) return false;
        if (query.source && row.session.source !== query.source) return false;
        if (pattern && !this.matchesSearch(owner, row.session, pattern)) return false;
        if (cursor && !olderThanCursor(row.session, cursor[0], cursor[1])) return false;
        return true;
      })
      .sort((a, b) => byUpdatedDesc(a.session, b.session));
    const page = matched.slice(0, query.limit);
    const last = page.at(-1);
    return {
      sessions: page.map((row) => this.sessionListItem(owner, row.session)),
      nextCursor: matched.length > query.limit && last ? encodeCursor(last.session.updatedAt, last.session.id) : null,
    };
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
    return this.state.sessions
      .filter((row) => {
        if (row.ownerId !== owner.id || row.projectKey !== projectKey) return false;
        if (row.session.agentId !== agentId || row.session.source !== source || row.session.sourceRef !== sourceRef) return false;
        if (!includeEval && row.session.source === "eval") return false;
        return true;
      })
      .sort((a, b) => byUpdatedDesc(a.session, b.session))
      .slice(0, limit)
      .map((row) => copy(row.session));
  }

  async sessionStats(
    owner: OwnerScope,
    projectKey: string,
    agentId: string | undefined,
    since: string,
    includeEval = false,
  ): Promise<SessionStats> {
    const sessions = this.state.sessions.filter((row) => {
      if (row.ownerId !== owner.id || row.projectKey !== projectKey) return false;
      if (agentId !== undefined && row.session.agentId !== agentId) return false;
      if (!includeEval && row.session.source === "eval") return false;
      return true;
    });
    const sessionIds = new Set(sessions.map((row) => row.session.id));
    const turns = this.state.turns
      .filter((row) => row.ownerId === owner.id && sessionIds.has(row.turn.sessionId))
      .map((row) => row.turn);
    let lastActivityAt: string | null = null;
    let active = 0;
    let waiting = 0;
    let last7Days = 0;
    for (const row of sessions) {
      if (row.session.status === "running" || row.session.status === "waiting") active += 1;
      if (row.session.status === "waiting") waiting += 1;
      if (row.session.createdAt >= since) last7Days += 1;
      if (lastActivityAt === null || row.session.updatedAt > lastActivityAt) lastActivityAt = row.session.updatedAt;
    }
    let turnsFinished7d = 0;
    let turnsSucceeded7d = 0;
    let cost7d = 0;
    let anyCost7d = false;
    let costTotal = 0;
    let anyCost = false;
    for (const turn of turns) {
      if (turn.startedAt >= since && TERMINAL_TURN.has(turn.status)) turnsFinished7d += 1;
      if (turn.startedAt >= since && turn.status === "succeeded") turnsSucceeded7d += 1;
      if (turn.costUsd !== null) {
        anyCost = true;
        costTotal += turn.costUsd;
        if (turn.startedAt >= since) {
          anyCost7d = true;
          cost7d += turn.costUsd;
        }
      }
    }
    return {
      total: sessions.length,
      active,
      waiting,
      last7Days,
      lastActivityAt,
      turnsFinished7d,
      turnsSucceeded7d,
      cost7d: anyCost7d ? cost7d : null,
      costTotal: anyCost ? costTotal : null,
    };
  }

  async listChildSessions(owner: OwnerScope, parentId: string): Promise<AgentSession[]> {
    const found: SessionRecord[] = [];
    const seen = new Set<string>();
    const queue = [parentId];
    while (queue.length > 0) {
      const id = queue.shift()!;
      for (const row of this.state.sessions) {
        if (row.ownerId !== owner.id || row.session.source !== "eval" || row.session.sourceRef !== id) continue;
        if (seen.has(row.session.id)) continue;
        seen.add(row.session.id);
        found.push(row);
        queue.push(row.session.id);
      }
    }
    found.sort((a, b) => {
      if (a.session.createdAt !== b.session.createdAt) return a.session.createdAt < b.session.createdAt ? -1 : 1;
      return compareId(a.session.id, b.session.id);
    });
    return found.map((row) => copy(row.session));
  }

  async listEvalRootSessions(
    owner: OwnerScope,
    filter: { sourceRefs?: string[]; createdBefore?: string } = {},
  ): Promise<AgentSession[]> {
    if (filter.sourceRefs && filter.sourceRefs.length === 0) return [];
    const ids = new Set(
      this.state.sessions.filter((row) => row.ownerId === owner.id).map((row) => row.session.id),
    );
    return this.state.sessions
      .filter((row) => {
        if (row.ownerId !== owner.id || row.session.source !== "eval") return false;
        const ref = row.session.sourceRef;
        if (ref !== null && ids.has(ref)) return false;
        if (filter.sourceRefs && (ref === null || !filter.sourceRefs.includes(ref))) return false;
        if (filter.createdBefore && !(row.session.createdAt < filter.createdBefore)) return false;
        return true;
      })
      .sort((a, b) => {
        if (a.session.createdAt !== b.session.createdAt) return a.session.createdAt < b.session.createdAt ? -1 : 1;
        return compareId(a.session.id, b.session.id);
      })
      .map((row) => copy(row.session));
  }

  async deleteSessions(owner: OwnerScope, sessionIds: string[]): Promise<void> {
    this.atomic(() => this.deleteSessionsBody(owner, sessionIds));
  }

  async sessionIdsOf(owner: OwnerScope, projectKey: string, agentId: string): Promise<string[]> {
    return this.state.sessions
      .filter((row) => row.ownerId === owner.id && row.projectKey === projectKey && row.session.agentId === agentId)
      .map((row) => row.session.id);
  }

  async appendMessage(owner: OwnerScope, message: Omit<AgentMessage, "seq">): Promise<AgentMessage> {
    return this.appendMessageBody(owner, message);
  }

  async listMessages(owner: OwnerScope, sessionId: string): Promise<AgentMessage[]> {
    return this.listMessagesBody(owner, sessionId);
  }

  async moveMessageToTurn(owner: OwnerScope, messageId: string, turnId: string): Promise<void> {
    this.moveMessageToTurnBody(owner, messageId, turnId);
  }

  async insertTurn(owner: OwnerScope, turn: Omit<AgentTurn, "seq">): Promise<AgentTurn> {
    return this.insertTurnBody(owner, turn);
  }

  async finishTurn(owner: OwnerScope, turnId: string, patch: TurnFinishPatch): Promise<void> {
    this.finishTurnBody(owner, turnId, patch);
  }

  async setTurnOutcome(owner: OwnerScope, turnId: string, status: TurnStatus, errorCode: string | null): Promise<void> {
    const row = this.turnOf(owner, turnId);
    if (!row) return;
    row.turn.status = status;
    row.turn.errorCode = errorCode;
  }

  async setTurnStatus(owner: OwnerScope, turnId: string, status: TurnStatus): Promise<void> {
    this.setTurnStatusBody(owner, turnId, status);
  }

  async getTurn(owner: OwnerScope, turnId: string): Promise<AgentTurn | undefined> {
    return this.getTurnBody(owner, turnId);
  }

  async listTurns(owner: OwnerScope, sessionId: string): Promise<AgentTurn[]> {
    return this.turnsFor(owner, sessionId).map((turn) => copy(turn));
  }

  async interruptedTurnIds(owner: OwnerScope): Promise<string[]> {
    return this.state.turns
      .filter((row) => row.ownerId === owner.id && (row.turn.status === "running" || row.turn.status === "waiting"))
      .map((row) => row.turn.id)
      .sort();
  }

  async failInterruptedTurns(owner: OwnerScope, now: string): Promise<number> {
    return this.atomic(() => {
      let changes = 0;
      for (const row of this.state.turns) {
        if (row.ownerId !== owner.id) continue;
        if (row.turn.status !== "running" && row.turn.status !== "waiting") continue;
        row.turn.status = "failed";
        row.turn.errorCode = "agent.host_restarted";
        row.turn.endedAt = now;
        changes += 1;
      }
      for (const row of this.state.sessions) {
        if (row.ownerId !== owner.id) continue;
        if (row.session.status !== "running" && row.session.status !== "waiting") continue;
        row.session.status = "open";
        row.session.updatedAt = now;
      }
      for (const row of this.state.approvals) {
        if (row.ownerId !== owner.id || row.approval.status !== "pending") continue;
        row.approval.status = "expired";
      }
      return changes;
    });
  }

  async insertDelivery(owner: OwnerScope, delivery: AgentDelivery): Promise<void> {
    this.requireSession(owner, delivery.sessionId);
    this.requireTurn(owner, delivery.turnId);
    if (this.deliveryOf(owner, delivery.turnId)) throw unique("agent_deliveries.turn_id");
    this.state.deliveries.push({ ownerId: owner.id, delivery: copy(delivery) });
  }

  async getDelivery(owner: OwnerScope, turnId: string): Promise<AgentDelivery | undefined> {
    const row = this.deliveryOf(owner, turnId);
    return row ? copy(row.delivery) : undefined;
  }

  async listDeliveries(owner: OwnerScope, sessionId: string): Promise<AgentDelivery[]> {
    return this.state.deliveries
      .filter((row) => row.ownerId === owner.id && row.delivery.sessionId === sessionId)
      .sort((a, b) => {
        if (a.delivery.createdAt !== b.delivery.createdAt) return a.delivery.createdAt < b.delivery.createdAt ? -1 : 1;
        return compareId(a.delivery.turnId, b.delivery.turnId);
      })
      .map((row) => copy(row.delivery));
  }

  async updateDelivery(owner: OwnerScope, turnId: string, patch: DeliveryPatch, now: string): Promise<void> {
    const row = this.deliveryOf(owner, turnId);
    if (!row) return;
    const next = { ...row.delivery, updatedAt: now };
    if (patch.state !== undefined) next.state = patch.state;
    if (patch.attempts !== undefined) next.attempts = patch.attempts;
    if (patch.errorCode !== undefined) next.errorCode = patch.errorCode;
    if (patch.errorMessage !== undefined) next.errorMessage = patch.errorMessage;
    if (patch.retryable !== undefined) next.retryable = patch.retryable;
    if (patch.nextAttemptAt !== undefined) next.nextAttemptAt = patch.nextAttemptAt;
    row.delivery = next;
  }

  async claimDelivery(
    owner: OwnerScope,
    turnId: string,
    states: string[],
    now: string,
    options: { dueRetry?: boolean } = {},
  ): Promise<AgentDelivery | undefined> {
    const row = this.deliveryOf(owner, turnId);
    if (!row || !states.includes(row.delivery.state)) return undefined;
    if (options.dueRetry) {
      const due = row.delivery.retryable && row.delivery.nextAttemptAt !== null && row.delivery.nextAttemptAt <= now;
      if (!due) return undefined;
    }
    row.delivery = {
      ...row.delivery,
      state: "sending",
      attempts: row.delivery.attempts + 1,
      errorCode: null,
      errorMessage: null,
      retryable: false,
      nextAttemptAt: null,
      updatedAt: now,
    };
    return copy(row.delivery);
  }

  async dueDeliveries(owner: OwnerScope, now: string): Promise<AgentDelivery[]> {
    return this.state.deliveries
      .filter((row) => {
        if (row.ownerId !== owner.id || row.delivery.state !== "failed" || !row.delivery.retryable) return false;
        return row.delivery.nextAttemptAt !== null && row.delivery.nextAttemptAt <= now;
      })
      .sort((a, b) => {
        const left = a.delivery.nextAttemptAt ?? "";
        const right = b.delivery.nextAttemptAt ?? "";
        if (left !== right) return left < right ? -1 : 1;
        return compareId(a.delivery.turnId, b.delivery.turnId);
      })
      .map((row) => copy(row.delivery));
  }

  async settleInterruptedDeliveries(owner: OwnerScope, now: string): Promise<string[]> {
    const ids: string[] = [];
    for (const row of this.state.deliveries) {
      if (row.ownerId !== owner.id || row.delivery.state !== "sending") continue;
      ids.push(row.delivery.turnId);
      row.delivery = {
        ...row.delivery,
        state: "unknown",
        errorCode: "CHANNEL_SEND_OUTCOME_UNKNOWN",
        errorMessage: "The Host restarted while the reply was being sent",
        retryable: false,
        nextAttemptAt: null,
        updatedAt: now,
      };
    }
    return ids;
  }

  async latestUndelivered(owner: OwnerScope, agentId: string, projectKey: string): Promise<AgentDelivery | undefined> {
    const sessions = new Set(
      this.state.sessions
        .filter((row) => row.ownerId === owner.id && row.projectKey === projectKey && row.session.agentId === agentId)
        .map((row) => row.session.id),
    );
    const rows = this.state.deliveries.filter(
      (row) =>
        row.ownerId === owner.id &&
        sessions.has(row.delivery.sessionId) &&
        (row.delivery.state === "failed" || row.delivery.state === "unknown"),
    );
    rows.sort((a, b) => {
      if (a.delivery.updatedAt !== b.delivery.updatedAt) return a.delivery.updatedAt < b.delivery.updatedAt ? 1 : -1;
      return compareId(b.delivery.turnId, a.delivery.turnId);
    });
    const first = rows[0];
    return first ? copy(first.delivery) : undefined;
  }

  async insertSpan(owner: OwnerScope, span: AgentSpan): Promise<void> {
    this.requireTurn(owner, span.turnId);
    if (this.state.spans.some((row) => row.ownerId === owner.id && row.span.id === span.id)) throw unique("agent_spans.span_id");
    this.state.spans.push({ ownerId: owner.id, span: copy(span) });
  }

  async listSpansForTurn(owner: OwnerScope, turnId: string): Promise<AgentSpan[]> {
    return this.state.spans
      .filter((row) => row.ownerId === owner.id && row.span.turnId === turnId)
      .sort((a, b) => {
        if (a.span.startedAt !== b.span.startedAt) return a.span.startedAt < b.span.startedAt ? -1 : 1;
        return compareId(a.span.id, b.span.id);
      })
      .map((row) => copy(row.span));
  }

  async listSpansForSession(owner: OwnerScope, sessionId: string): Promise<AgentSpan[]> {
    const seqOf = new Map(this.turnsFor(owner, sessionId).map((turn) => [turn.id, turn.seq]));
    return this.state.spans
      .filter((row) => row.ownerId === owner.id && seqOf.has(row.span.turnId))
      .map((row) => row.span)
      .sort((a, b) => {
        const seq = (seqOf.get(a.turnId) ?? 0) - (seqOf.get(b.turnId) ?? 0);
        if (seq !== 0) return seq;
        if (a.startedAt !== b.startedAt) return a.startedAt < b.startedAt ? -1 : 1;
        return compareId(a.id, b.id);
      })
      .map((span) => copy(span));
  }

  async recordEvalScore(owner: OwnerScope, score: AgentEvalScore): Promise<void> {
    this.recordEvalScoreBody(owner, score);
  }

  async listEvalScores(owner: OwnerScope, sessionId: string): Promise<AgentEvalScore[]> {
    const seqOf = new Map(this.turnsFor(owner, sessionId).map((turn) => [turn.id, turn.seq]));
    return this.state.scores
      .filter((row) => row.ownerId === owner.id && seqOf.has(row.score.turnId))
      .sort((a, b) => {
        const seq = (seqOf.get(a.score.turnId) ?? 0) - (seqOf.get(b.score.turnId) ?? 0);
        if (seq !== 0) return seq;
        return compareId(a.score.metric, b.score.metric);
      })
      .map((row) => copy(row.score));
  }

  async insertApproval(owner: OwnerScope, approval: AgentApproval): Promise<void> {
    this.insertApprovalBody(owner, approval);
  }

  async getPendingApproval(owner: OwnerScope, sessionId: string): Promise<AgentApproval | undefined> {
    const row = this.state.approvals.find(
      (item) => item.ownerId === owner.id && item.approval.sessionId === sessionId && item.approval.status === "pending",
    );
    return row ? copy(row.approval) : undefined;
  }

  async findApprovalByPayload(owner: OwnerScope, sessionId: string, payloadHash: string): Promise<AgentApproval | undefined> {
    const rows = this.state.approvals.filter(
      (item) => item.ownerId === owner.id && item.approval.sessionId === sessionId && item.approval.payloadHash === payloadHash,
    );
    rows.sort((a, b) => (a.approval.createdAt < b.approval.createdAt ? 1 : a.approval.createdAt > b.approval.createdAt ? -1 : 0));
    const first = rows[0];
    return first ? copy(first.approval) : undefined;
  }

  async listApprovals(owner: OwnerScope, sessionId: string): Promise<AgentApproval[]> {
    return this.state.approvals
      .filter((row) => row.ownerId === owner.id && row.approval.sessionId === sessionId)
      .sort((a, b) => {
        if (a.approval.createdAt !== b.approval.createdAt) return a.approval.createdAt < b.approval.createdAt ? -1 : 1;
        return compareId(a.approval.id, b.approval.id);
      })
      .map((row) => copy(row.approval));
  }

  async listPendingApprovals(
    owner: OwnerScope,
    projectKey: string,
    includeEval = false,
  ): Promise<Array<AgentApproval & { agentId: string }>> {
    const rows: Array<AgentApproval & { agentId: string }> = [];
    for (const row of this.state.approvals) {
      if (row.ownerId !== owner.id || row.approval.status !== "pending") continue;
      const session = this.sessionOf(owner, row.approval.sessionId);
      if (!session || session.projectKey !== projectKey) continue;
      if (!includeEval && session.session.source === "eval") continue;
      rows.push({ ...copy(row.approval), agentId: session.session.agentId });
    }
    rows.sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : compareId(a.id, b.id)));
    return rows;
  }

  async decideApproval(owner: OwnerScope, approvalId: string, patch: ApprovalDecisionPatch): Promise<void> {
    this.decideApprovalBody(owner, approvalId, patch);
  }

  async expireApprovals(owner: OwnerScope, now: string): Promise<Array<{ approvalId: string; sessionId: string }>> {
    return this.atomic(() => this.expireApprovalsBody(owner, now));
  }

  async closePendingApprovalsOfTurn(owner: OwnerScope, turnId: string, now: string): Promise<string[]> {
    return this.atomic(() => this.closePendingApprovalsOfTurnBody(owner, turnId, now));
  }

  async getApproval(owner: OwnerScope, approvalId: string): Promise<AgentApproval | undefined> {
    const row = this.approvalOf(owner, approvalId);
    return row ? copy(row.approval) : undefined;
  }

  async markPayloadExecuted(owner: OwnerScope, sessionId: string, payloadHash: string, now: string): Promise<void> {
    this.markPayloadExecutedBody(owner, sessionId, payloadHash, now);
  }

  async hasExecutedPayload(owner: OwnerScope, sessionId: string, payloadHash: string): Promise<boolean> {
    return this.state.executed.some(
      (row) => row.ownerId === owner.id && row.sessionId === sessionId && row.payloadHash === payloadHash,
    );
  }

  async getOutboundState(owner: OwnerScope, sessionId: string, operationKey: string): Promise<OutboundSendState | undefined> {
    return this.state.outbound.find(
      (row) => row.ownerId === owner.id && row.sessionId === sessionId && row.operationKey === operationKey,
    )?.state;
  }

  async setOutboundState(
    owner: OwnerScope,
    sessionId: string,
    operationKey: string,
    state: OutboundSendState,
    now: string,
  ): Promise<void> {
    this.requireSession(owner, sessionId);
    const existing = this.state.outbound.find(
      (row) => row.ownerId === owner.id && row.sessionId === sessionId && row.operationKey === operationKey,
    );
    if (existing) {
      existing.state = state;
      existing.updatedAt = now;
      return;
    }
    this.state.outbound.push({ ownerId: owner.id, sessionId, operationKey, state, updatedAt: now });
  }

  async claimOutbound(
    owner: OwnerScope,
    sessionId: string,
    operationKey: string,
    now: string,
  ): Promise<"claimed" | OutboundSendState> {
    this.requireSession(owner, sessionId);
    const existing = this.state.outbound.find(
      (row) => row.ownerId === owner.id && row.sessionId === sessionId && row.operationKey === operationKey,
    );
    if (existing) return existing.state;
    this.state.outbound.push({ ownerId: owner.id, sessionId, operationKey, state: "unknown", updatedAt: now });
    return "claimed";
  }

  async getScheduleNextRun(owner: OwnerScope, projectKey: string, agentId: string): Promise<string | undefined> {
    return this.state.schedules.find(
      (row) => row.ownerId === owner.id && row.projectKey === projectKey && row.agentId === agentId,
    )?.nextRunAt;
  }

  async setScheduleNextRun(owner: OwnerScope, projectKey: string, agentId: string, nextRunAt: string): Promise<void> {
    const existing = this.state.schedules.find(
      (row) => row.ownerId === owner.id && row.projectKey === projectKey && row.agentId === agentId,
    );
    if (existing) {
      existing.nextRunAt = nextRunAt;
      return;
    }
    this.state.schedules.push({ ownerId: owner.id, projectKey, agentId, nextRunAt });
  }

  async claimWebChatSlug(claim: WebChatSlugClaim): Promise<WebChatSlugClaim> {
    const held = this.state.slugClaims.find((row) => row.slug === claim.slug);
    if (held) return slugClaimOf(held);
    const record: SlugClaimRecord = { slug: claim.slug, ownerId: claim.owner.id, projectKey: claim.projectKey, agentId: claim.agentId, claimedAt: claim.claimedAt };
    this.state.slugClaims.push(record);
    return slugClaimOf(record);
  }

  async getWebChatSlugClaim(slug: string): Promise<WebChatSlugClaim | undefined> {
    const held = this.state.slugClaims.find((row) => row.slug === slug);
    return held ? slugClaimOf(held) : undefined;
  }

  async releaseWebChatSlug(owner: OwnerScope, projectKey: string, agentId: string, slug: string): Promise<void> {
    this.state.slugClaims = this.state.slugClaims.filter(
      (row) => !(row.slug === slug && row.ownerId === owner.id && row.projectKey === projectKey && row.agentId === agentId),
    );
  }

  async startTurn(owner: OwnerScope, input: StartTurnInput): Promise<StartedTurn> {
    return this.atomic(() => this.startTurnBody(owner, input));
  }

  async recordApprovalWait(owner: OwnerScope, approval: AgentApproval): Promise<void> {
    this.atomic(() => {
      this.insertApprovalBody(owner, approval);
      this.updateSessionBody(owner, approval.sessionId, { status: "waiting" }, approval.createdAt);
    });
  }

  async adoptThreadSession(
    owner: OwnerScope,
    projectKey: string,
    previousSessionId: string | null,
    session: AgentSession,
    now: string,
  ): Promise<void> {
    this.atomic(() => {
      if (previousSessionId !== null) this.clearSessionThreadBody(owner, previousSessionId, now);
      this.insertSessionBody(owner, projectKey, session);
    });
  }

  async pauseTurnForApproval(owner: OwnerScope, turnId: string, sessionId: string, now: string): Promise<void> {
    this.atomic(() => {
      this.setTurnStatusBody(owner, turnId, "waiting");
      this.updateSessionBody(owner, sessionId, { status: "waiting" }, now);
    });
  }

  async resumeTurnAfterApproval(owner: OwnerScope, turnId: string, sessionId: string, now: string): Promise<void> {
    this.atomic(() => {
      this.setTurnStatusBody(owner, turnId, "running");
      this.updateSessionBody(owner, sessionId, { status: "running" }, now);
    });
  }

  async commitTurnFinish(owner: OwnerScope, input: CommitTurnFinishInput): Promise<string[]> {
    return this.atomic(() => this.commitTurnFinishBody(owner, input));
  }

  async commitApprovalDecision(owner: OwnerScope, input: CommitApprovalDecisionInput): Promise<void> {
    this.atomic(() => {
      this.decideApprovalBody(owner, input.approvalId, {
        status: input.status,
        decidedAt: input.decidedAt,
        actor: input.actor,
      });
      if (input.markExecuted) this.markPayloadExecutedBody(owner, input.sessionId, input.payloadHash, input.decidedAt);
      this.updateSessionBody(owner, input.sessionId, { status: "open" }, input.decidedAt);
    });
  }

  private appendRevisionBody(owner: OwnerScope, projectKey: string, input: AppendRevisionInput): number {
    const agentId = input.definition.id;
    const existing = this.definitionOf(owner, projectKey, agentId);
    const revision = (existing?.row.currentRevision ?? 0) + 1;
    this.state.revisions.push({
      ownerId: owner.id,
      projectKey,
      revision: {
        agentId,
        revision,
        definition: copy(input.definition),
        yaml: input.yaml,
        source: input.source,
        author: input.author ?? null,
        summary: input.summary ?? null,
        restoredFrom: input.restoredFrom ?? null,
        createdAt: input.now,
      },
    });
    if (existing) {
      existing.row = {
        ...existing.row,
        currentRevision: revision,
        archived: false,
        fileHash: input.fileHash,
        issues: [],
        updatedAt: input.now,
      };
    } else {
      this.state.definitions.push({
        ownerId: owner.id,
        projectKey,
        row: {
          agentId,
          currentRevision: revision,
          archived: false,
          fileHash: input.fileHash,
          issues: [],
          createdAt: input.now,
          updatedAt: input.now,
        },
      });
    }
    return revision;
  }

  private insertSessionBody(owner: OwnerScope, projectKey: string, session: AgentSession): void {
    if (this.sessionOf(owner, session.id)) throw unique("agent_sessions.session_id");
    if (session.threadKey !== null) {
      const clash = this.state.sessions.some(
        (row) =>
          row.ownerId === owner.id &&
          row.projectKey === projectKey &&
          row.session.agentId === session.agentId &&
          row.session.threadKey === session.threadKey,
      );
      if (clash) throw unique("agent_sessions.thread_key");
    }
    const stored = copy(session);
    if (stored.rolledFromSessionId === undefined) delete stored.rolledFromSessionId;
    this.state.sessions.push({ ownerId: owner.id, projectKey, session: stored });
  }

  private deleteSessionsBody(owner: OwnerScope, sessionIds: string[]): void {
    const ids = new Set<string>();
    for (const sessionId of sessionIds) {
      const row = this.sessionOf(owner, sessionId);
      if (row?.session.source === "eval") ids.add(sessionId);
    }
    if (ids.size === 0) return;
    const turnIds = new Set(
      this.state.turns.filter((row) => row.ownerId === owner.id && ids.has(row.turn.sessionId)).map((row) => row.turn.id),
    );
    const dropSession = (ownerId: string, sessionId: string) => ownerId === owner.id && ids.has(sessionId);
    this.state.sessions = this.state.sessions.filter((row) => !dropSession(row.ownerId, row.session.id));
    this.state.messages = this.state.messages.filter((row) => !dropSession(row.ownerId, row.message.sessionId));
    this.state.turns = this.state.turns.filter((row) => !dropSession(row.ownerId, row.turn.sessionId));
    this.state.spans = this.state.spans.filter((row) => !(row.ownerId === owner.id && turnIds.has(row.span.turnId)));
    this.state.scores = this.state.scores.filter((row) => !(row.ownerId === owner.id && turnIds.has(row.score.turnId)));
    this.state.approvals = this.state.approvals.filter((row) => !dropSession(row.ownerId, row.approval.sessionId));
    this.state.deliveries = this.state.deliveries.filter(
      (row) => !(row.ownerId === owner.id && (ids.has(row.delivery.sessionId) || turnIds.has(row.delivery.turnId))),
    );
    this.state.executed = this.state.executed.filter((row) => !dropSession(row.ownerId, row.sessionId));
    this.state.outbound = this.state.outbound.filter((row) => !dropSession(row.ownerId, row.sessionId));
  }

  private appendMessageBody(owner: OwnerScope, message: Omit<AgentMessage, "seq">): AgentMessage {
    this.requireSession(owner, message.sessionId);
    if (this.state.messages.some((row) => row.ownerId === owner.id && row.message.id === message.id)) {
      throw unique("agent_messages.message_id");
    }
    const seq = nextSeq(
      this.state.messages
        .filter((row) => row.ownerId === owner.id && row.message.sessionId === message.sessionId)
        .map((row) => row.message.seq),
    );
    const stored = storedMessage(message, seq);
    this.state.messages.push({ ownerId: owner.id, message: copy(stored) });
    return copy(stored);
  }

  private insertTurnBody(owner: OwnerScope, turn: Omit<AgentTurn, "seq">): AgentTurn {
    this.requireSession(owner, turn.sessionId);
    if (this.turnOf(owner, turn.id)) throw unique("agent_turns.turn_id");
    const seq = nextSeq(this.turnsFor(owner, turn.sessionId).map((item) => item.seq));
    const stored: AgentTurn = { ...turn, seq };
    this.state.turns.push({ ownerId: owner.id, turn: copy(stored) });
    return copy(stored);
  }

  private insertApprovalBody(owner: OwnerScope, approval: AgentApproval): void {
    this.requireSession(owner, approval.sessionId);
    if (this.approvalOf(owner, approval.id)) throw unique("agent_approvals.approval_id");
    if (
      approval.status === "pending" &&
      this.state.approvals.some(
        (row) => row.ownerId === owner.id && row.approval.sessionId === approval.sessionId && row.approval.status === "pending",
      )
    ) {
      throw unique("agent_approvals.session_id");
    }
    this.state.approvals.push({ ownerId: owner.id, approval: copy(approval) });
  }

  private startTurnBody(owner: OwnerScope, input: StartTurnInput): StartedTurn {
    if (!this.sessionOf(owner, input.sessionId)) throw foreignKey();
    if (input.resumeTurnId) {
      const prior = this.getTurnBody(owner, input.resumeTurnId);
      if (prior && prior.sessionId === input.sessionId && prior.status === "running") {
        const messages = this.listMessagesBody(owner, input.sessionId);
        const userMessage = messages.find((message) => message.turnId === prior.id && message.role === "user");
        if (userMessage) {
          this.updateSessionBody(owner, input.sessionId, { status: "running" }, input.now);
          const session = this.getSessionBody(owner, input.sessionId);
          if (!session) throw foreignKey();
          return copy({
            session,
            turn: prior,
            history: messages.filter((message) => message.id !== userMessage.id),
            userMessage,
          });
        }
      }
    }
    const messages = this.listMessagesBody(owner, input.sessionId);
    const retried = input.resumeTurnId
      ? messages.find((message) => message.turnId === input.resumeTurnId && message.role === "user")
      : undefined;
    const own = messages.filter((message) => message.id !== retried?.id);
    const rolledFrom =
      input.rolledFromSessionId ?? this.sessionOf(owner, input.sessionId)?.session.rolledFromSessionId;
    let carried: AgentMessage[] = [];
    if (own.length === 0 && rolledFrom !== undefined && input.allowCarriedHistory) {
      const priorMessages = this.listMessagesBody(owner, rolledFrom);
      carried = priorMessages.slice(Math.max(0, priorMessages.length - input.carryLimit));
    }
    const turn = this.insertTurnBody(owner, {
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
    const userMessage = retried
      ? this.retakeMessage(owner, retried, turn.id)
      : this.appendMessageBody(owner, {
          id: input.messageId,
          sessionId: input.sessionId,
          turnId: turn.id,
          role: "user",
          author: input.author,
          text: input.text,
          createdAt: input.now,
        });
    this.updateSessionBody(
      owner,
      input.sessionId,
      { status: "running", ...(input.title !== null ? { title: input.title } : {}) },
      input.now,
    );
    const session = this.getSessionBody(owner, input.sessionId);
    if (!session) throw foreignKey();
    return copy({ session, turn, history: [...carried, ...own], userMessage });
  }

  private retakeMessage(owner: OwnerScope, retried: AgentMessage, turnId: string): AgentMessage {
    this.moveMessageToTurnBody(owner, retried.id, turnId);
    return { ...retried, turnId };
  }

  private commitTurnFinishBody(owner: OwnerScope, input: CommitTurnFinishInput): string[] {
    const assistant = input.assistant;
    if (assistant && (assistant.text.length > 0 || (assistant.parts?.length ?? 0) > 0)) {
      this.appendMessageBody(owner, {
        id: assistant.id,
        sessionId: input.sessionId,
        turnId: input.turnId,
        role: "assistant",
        author: assistant.author,
        text: assistant.text,
        ...(assistant.parts && assistant.parts.length > 0 ? { parts: assistant.parts } : {}),
        createdAt: assistant.createdAt,
      });
    }
    this.finishTurnBody(owner, input.turnId, input.outcome);
    for (const score of input.evalScores ?? []) {
      this.recordEvalScoreBody(owner, {
        turnId: input.turnId,
        metric: score.metric,
        score: score.score,
        recordedAt: input.now,
      });
    }
    const closed = this.closePendingApprovalsOfTurnBody(owner, input.turnId, input.now);
    this.updateSessionBody(owner, input.sessionId, { status: input.sessionStatus }, input.now);
    return closed;
  }

  private finishTurnBody(owner: OwnerScope, turnId: string, patch: TurnFinishPatch): void {
    const row = this.turnOf(owner, turnId);
    if (!row) return;
    row.turn.status = patch.status;
    row.turn.errorCode = patch.errorCode;
    row.turn.errorMessage = patch.errorMessage ?? null;
    row.turn.inputTokens = patch.inputTokens;
    row.turn.outputTokens = patch.outputTokens;
    row.turn.costUsd = patch.costUsd;
    row.turn.endedAt = patch.endedAt;
  }

  private recordEvalScoreBody(owner: OwnerScope, score: AgentEvalScore): void {
    const existing = this.state.scores.find(
      (row) => row.ownerId === owner.id && row.score.turnId === score.turnId && row.score.metric === score.metric,
    );
    if (existing) {
      existing.score = copy(score);
      return;
    }
    this.requireTurn(owner, score.turnId);
    this.state.scores.push({ ownerId: owner.id, score: copy(score) });
  }

  private decideApprovalBody(owner: OwnerScope, approvalId: string, patch: ApprovalDecisionPatch): void {
    const row = this.approvalOf(owner, approvalId);
    if (!row || row.approval.status !== "pending") return;
    row.approval = {
      ...row.approval,
      status: patch.status,
      decidedAt: patch.decidedAt,
      actor: patch.actor ? copy(patch.actor) : null,
    };
  }

  private expireApprovalsBody(owner: OwnerScope, now: string): Array<{ approvalId: string; sessionId: string }> {
    const due = this.state.approvals.filter(
      (row) => row.ownerId === owner.id && row.approval.status === "pending" && row.approval.expiresAt <= now,
    );
    const expired = due.map((row) => ({ approvalId: row.approval.id, sessionId: row.approval.sessionId }));
    for (const item of expired) {
      this.decideApprovalBody(owner, item.approvalId, { status: "expired", decidedAt: now, actor: null });
    }
    return expired;
  }

  private closePendingApprovalsOfTurnBody(owner: OwnerScope, turnId: string, now: string): string[] {
    const ids = this.state.approvals
      .filter((row) => row.ownerId === owner.id && row.approval.turnId === turnId && row.approval.status === "pending")
      .map((row) => row.approval.id);
    for (const approvalId of ids) {
      this.decideApprovalBody(owner, approvalId, { status: "expired", decidedAt: now, actor: null });
    }
    return ids;
  }

  private markPayloadExecutedBody(owner: OwnerScope, sessionId: string, payloadHash: string, now: string): void {
    this.requireSession(owner, sessionId);
    const exists = this.state.executed.some(
      (row) => row.ownerId === owner.id && row.sessionId === sessionId && row.payloadHash === payloadHash,
    );
    if (exists) return;
    this.state.executed.push({ ownerId: owner.id, sessionId, payloadHash, executedAt: now });
  }

  private clearSessionThreadBody(owner: OwnerScope, sessionId: string, now: string): void {
    const row = this.sessionOf(owner, sessionId);
    if (!row) return;
    row.session.threadKey = null;
    row.session.updatedAt = now;
  }

  private updateSessionBody(owner: OwnerScope, sessionId: string, patch: SessionPatch, now: string): void {
    const row = this.sessionOf(owner, sessionId);
    if (!row) return;
    if (patch.status !== undefined) row.session.status = patch.status;
    if (patch.backend !== undefined) row.session.backend = patch.backend;
    if (patch.title !== undefined) row.session.title = patch.title;
    row.session.updatedAt = now;
  }

  private moveMessageToTurnBody(owner: OwnerScope, messageId: string, turnId: string): void {
    const row = this.state.messages.find((item) => item.ownerId === owner.id && item.message.id === messageId);
    if (!row) return;
    row.message.turnId = turnId;
  }

  private setTurnStatusBody(owner: OwnerScope, turnId: string, status: TurnStatus): void {
    const row = this.turnOf(owner, turnId);
    if (!row) return;
    row.turn.status = status;
  }

  private definitionOf(owner: OwnerScope, projectKey: string, agentId: string): DefinitionRecord | undefined {
    return this.state.definitions.find(
      (row) => row.ownerId === owner.id && row.projectKey === projectKey && row.row.agentId === agentId,
    );
  }

  private revisionOf(owner: OwnerScope, projectKey: string, agentId: string, revision: number): RevisionRecord | undefined {
    return this.state.revisions.find(
      (row) =>
        row.ownerId === owner.id &&
        row.projectKey === projectKey &&
        row.revision.agentId === agentId &&
        row.revision.revision === revision,
    );
  }

  private revisionMeta(revision: AgentRevision): AgentRevisionMeta {
    return {
      agentId: revision.agentId,
      revision: revision.revision,
      source: revision.source,
      author: revision.author,
      summary: revision.summary,
      restoredFrom: revision.restoredFrom,
      createdAt: revision.createdAt,
    };
  }

  private sessionOf(owner: OwnerScope, sessionId: string): SessionRecord | undefined {
    return this.state.sessions.find((row) => row.ownerId === owner.id && row.session.id === sessionId);
  }

  private requireSession(owner: OwnerScope, sessionId: string): SessionRecord {
    const row = this.sessionOf(owner, sessionId);
    if (!row) throw foreignKey();
    return row;
  }

  private getSessionBody(owner: OwnerScope, sessionId: string): (AgentSession & { projectKey: string }) | undefined {
    const row = this.sessionOf(owner, sessionId);
    return row ? { ...copy(row.session), projectKey: row.projectKey } : undefined;
  }

  private turnOf(owner: OwnerScope, turnId: string): TurnRecord | undefined {
    return this.state.turns.find((row) => row.ownerId === owner.id && row.turn.id === turnId);
  }

  private requireTurn(owner: OwnerScope, turnId: string): TurnRecord {
    const row = this.turnOf(owner, turnId);
    if (!row) throw foreignKey();
    return row;
  }

  private getTurnBody(owner: OwnerScope, turnId: string): AgentTurn | undefined {
    const row = this.turnOf(owner, turnId);
    return row ? copy(row.turn) : undefined;
  }

  private turnsFor(owner: OwnerScope, sessionId: string): AgentTurn[] {
    return this.state.turns
      .filter((row) => row.ownerId === owner.id && row.turn.sessionId === sessionId)
      .map((row) => row.turn)
      .sort((a, b) => a.seq - b.seq);
  }

  private approvalOf(owner: OwnerScope, approvalId: string): ApprovalRecord | undefined {
    return this.state.approvals.find((row) => row.ownerId === owner.id && row.approval.id === approvalId);
  }

  private deliveryOf(owner: OwnerScope, turnId: string): DeliveryRecord | undefined {
    return this.state.deliveries.find((row) => row.ownerId === owner.id && row.delivery.turnId === turnId);
  }

  private listMessagesBody(owner: OwnerScope, sessionId: string): AgentMessage[] {
    return this.state.messages
      .filter((row) => row.ownerId === owner.id && row.message.sessionId === sessionId)
      .map((row) => row.message)
      .sort((a, b) => a.seq - b.seq)
      .map((message) => copy(message));
  }

  private matchesSearch(owner: OwnerScope, session: AgentSession, pattern: string): boolean {
    if (like(pattern, session.title) || like(pattern, session.id)) return true;
    return this.state.messages.some(
      (row) => row.ownerId === owner.id && row.message.sessionId === session.id && like(pattern, row.message.text),
    );
  }

  private sessionListItem(owner: OwnerScope, session: AgentSession): AgentSessionListItem {
    const turns = this.turnsFor(owner, session.id);
    let inputTokens = 0;
    let outputTokens = 0;
    let costUsd = 0;
    let anyCost = false;
    for (const turn of turns) {
      inputTokens += turn.inputTokens ?? 0;
      outputTokens += turn.outputTokens ?? 0;
      if (turn.costUsd !== null) {
        anyCost = true;
        costUsd += turn.costUsd;
      }
    }
    const last = turns.at(-1);
    return {
      ...copy(session),
      turnCount: turns.length,
      inputTokens,
      outputTokens,
      costUsd: anyCost ? costUsd : null,
      lastTurnStatus: last ? last.status : null,
    };
  }
}
