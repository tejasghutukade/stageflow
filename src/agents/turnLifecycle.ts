import type { UiPart } from "../artifacts/uiPart.js";
import type { OwnerScope } from "../owner/ownerScope.js";
import { getHostTelemetry } from "../telemetry/emitter.js";
import { isCoarseErrorCode, type TelemetryEventProperties } from "../telemetry/registry.js";
import type { ApprovalBroker, ApprovalOutcome } from "./approvalBroker.js";
import { isEvalSession } from "./evalSession.js";
import type { AgentStorePort } from "./storePort.js";
import type { AgentApproval, ApprovalActor, SessionStatus, TurnStatus } from "./store.js";

/** Turn statuses nothing can leave. */
export type TerminalTurnStatus = Exclude<TurnStatus, "running" | "waiting">;

export function isTerminalTurnStatus(status: TurnStatus): status is TerminalTurnStatus {
  return status !== "running" && status !== "waiting";
}

export type FinishInput = {
  status: TerminalTurnStatus;
  errorCode?: string | null;
  /** Why the turn failed, kept on the turn beside its code. */
  errorMessage?: string | null;
  /** The assistant's reply, written with the turn so the transcript and the outcome never disagree. */
  assistant?: { id: string; author: string; text: string; parts?: UiPart[] };
  usage?: { inputTokens?: number; outputTokens?: number };
  costUsd?: number | null;
  evalScores?: Array<{ metric: string; score: number }>;
  sessionStatus?: SessionStatus;
};

/**
 * The single owner of what may happen to a turn, its session and its approval. Every change of those statuses goes
 * through here, so the rows and the broker wake-up move together and an illegal move is refused instead of applied.
 *
 *   turn:     running <-> waiting -> succeeded | failed | cancelled      (terminal states are final)
 *   approval: pending -> approved | denied | expired                     (decided approvals are final)
 *   session:  open -> running <-> waiting -> open                        (follows its one active turn)
 *
 * Callers serialise these methods (AgentService runs them in its exclusive section).
 */
export class TurnLifecycle {
  constructor(
    private readonly store: AgentStorePort,
    private readonly broker: ApprovalBroker,
    private readonly nowIso: () => string,
    private readonly owner: () => OwnerScope,
  ) {}

  /** The turn is paused on a person. Refused (false) unless it is running; an already decided approval returns its outcome instead. */
  async wait(turnId: string, approvalId: string): Promise<"waiting" | ApprovalOutcome | "inactive"> {
    const scope = this.owner();
    const turn = await this.store.getTurn(scope, turnId);
    if (!turn || turn.status !== "running") return "inactive";
    const approval = await this.store.getApproval(scope, approvalId);
    // Decided between the request and this call: do not park on a decision that already happened.
    if (approval && approval.status !== "pending") return approval.status;
    await this.store.pauseTurnForApproval(scope, turnId, turn.sessionId, this.nowIso());
    return "waiting";
  }

  /** The decision arrived (or the wait ended): back to running. No-op unless the turn is waiting. */
  async resume(turnId: string): Promise<boolean> {
    const scope = this.owner();
    const turn = await this.store.getTurn(scope, turnId);
    if (!turn || turn.status !== "waiting") return false;
    await this.store.resumeTurnAfterApproval(scope, turnId, turn.sessionId, this.nowIso());
    return true;
  }

  /**
   * End a turn: succeeded, failed or cancelled. Writes the reply, the outcome, scores and session status together, and
   * closes any approval the turn still has open so it can no longer be approved. Returns false (and changes nothing)
   * when the turn is unknown or already over.
   */
  async finish(turnId: string, input: FinishInput): Promise<boolean> {
    const scope = this.owner();
    const turn = await this.store.getTurn(scope, turnId);
    if (!turn || isTerminalTurnStatus(turn.status)) return false;
    const now = this.nowIso();
    const assistant = input.assistant;
    const closed = await this.store.commitTurnFinish(scope, {
      turnId,
      sessionId: turn.sessionId,
      now,
      ...(assistant && (assistant.text.length > 0 || (assistant.parts?.length ?? 0) > 0)
        ? {
            assistant: {
              id: assistant.id,
              author: assistant.author,
              text: assistant.text,
              ...(assistant.parts && assistant.parts.length > 0 ? { parts: assistant.parts } : {}),
              createdAt: now,
            },
          }
        : {}),
      outcome: {
        status: input.status,
        errorCode: input.errorCode ?? null,
        errorMessage: input.errorMessage ?? null,
        inputTokens: input.usage?.inputTokens ?? null,
        outputTokens: input.usage?.outputTokens ?? null,
        costUsd: input.costUsd ?? null,
        endedAt: now,
      },
      ...(input.evalScores ? { evalScores: input.evalScores } : {}),
      sessionStatus: input.sessionStatus ?? "open",
    });
    for (const approvalId of closed) this.broker.settle(approvalId, "expired");
    await this.noteTurnFinished(turn.sessionId, input);
    return true;
  }

  /**
   * Project-agent turns only. An eval session is counted on `eval_run_finished` instead, so its turns emit nothing.
   * The operator agent and the Guide do not use this lifecycle.
   * A later channel-delivery correction is not a second event.
   */
  private async noteTurnFinished(sessionId: string, input: FinishInput): Promise<void> {
    try {
      const session = await this.store.getSession(this.owner(), sessionId);
      if (!session || isEvalSession(session)) return;
      const properties: TelemetryEventProperties["agent_turn_finished"] = { status: input.status };
      if (input.status === "failed" && input.errorCode && isCoarseErrorCode(input.errorCode)) {
        properties.error_code = input.errorCode;
      }
      getHostTelemetry().emit("agent_turn_finished", properties);
    } catch {
      /* a telemetry failure never changes the turn */
    }
  }

  /** The Host restarted: nothing can resume running turns, so they fail and their approvals close. */
  interruptedByRestart(): Promise<number> {
    return this.store.failInterruptedTurns(this.owner(), this.nowIso());
  }

  /** Close one open approval without a decision (its turn was stopped). Returns false when it was already decided. */
  async closeApproval(approvalId: string): Promise<boolean> {
    const scope = this.owner();
    const approval = await this.store.getApproval(scope, approvalId);
    if (!approval || approval.status !== "pending") return false;
    await this.store.decideApproval(scope, approvalId, { status: "expired", decidedAt: this.nowIso(), actor: null });
    this.broker.settle(approvalId, "expired");
    return true;
  }

  /** Expire every approval past its deadline and wake whoever waits on it. */
  async expireDue(): Promise<void> {
    const now = this.nowIso();
    const scope = this.owner();
    for (const { approvalId, sessionId } of await this.store.expireApprovals(scope, now)) {
      const session = await this.store.getSession(scope, sessionId);
      if (session?.status === "waiting") await this.store.updateSession(scope, sessionId, { status: "open" }, now);
      this.broker.settle(approvalId, "expired");
    }
  }

  /**
   * Record a decision on the session's pending approval. An approval whose turn is already over is closed instead of
   * approved, so a late click cannot run an action nobody is waiting for or pre-approve a later identical call.
   * Returns the decided approval, or "stale" when the approval had to be closed.
   */
  async decide(pending: AgentApproval, decision: "approve" | "deny", actor: ApprovalActor): Promise<{ approval: AgentApproval } | "stale"> {
    const now = this.nowIso();
    const scope = this.owner();
    const turn = pending.turnId ? await this.store.getTurn(scope, pending.turnId) : undefined;
    if (turn && isTerminalTurnStatus(turn.status)) {
      await this.closeApproval(pending.id);
      return "stale";
    }
    const status = decision === "approve" ? "approved" : "denied";
    await this.store.commitApprovalDecision(scope, {
      approvalId: pending.id,
      sessionId: pending.sessionId,
      payloadHash: pending.payloadHash,
      status,
      decidedAt: now,
      actor,
      markExecuted: decision === "approve",
    });
    this.broker.settle(pending.id, status);
    return { approval: { ...pending, status, decidedAt: now, actor } };
  }

  /**
   * A channel reply that could not be delivered turns a succeeded turn into a failure, and one that finally arrives puts
   * it right. Only that one marker moves; a turn that is unfinished, cancelled or failed for another reason is left alone.
   */
  async replyDelivery(turnId: string, delivered: boolean): Promise<void> {
    const turn = await this.store.getTurn(this.owner(), turnId);
    if (!turn) return;
    const undelivered = turn.status === "failed" && turn.errorCode === "agent.reply_undelivered";
    if (delivered) {
      if (undelivered) await this.store.setTurnOutcome(this.owner(), turnId, "succeeded", null);
    } else if (turn.status === "succeeded") {
      await this.store.setTurnOutcome(this.owner(), turnId, "failed", "agent.reply_undelivered");
    }
  }

  /** Delivery sends a restart cut off: their turns wait for a person. Only finished (succeeded) turns are marked. */
  async replyUnconfirmed(turnIds: string[]): Promise<void> {
    for (const turnId of turnIds) await this.replyDelivery(turnId, false);
  }
}
