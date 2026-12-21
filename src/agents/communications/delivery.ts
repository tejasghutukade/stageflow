import { CHANNEL_ERROR_INFO } from "../../channels/errorInfo.js";
import { ChannelError } from "../../channels/errors.js";
import { isAuthenticatedChannelSource } from "../consumerSafety.js";
import { AgentError } from "../errors.js";
import type { ConsumerAuthorization } from "../../identity/authorization.js";
import { ConsumerAccessError } from "../../identity/types.js";
import type { DeliveryClaim, DeliveryInput } from "../ledgers.js";
import type { AgentService } from "../service.js";
import type { AgentDelivery } from "../store.js";

/** Waits before each automatic retry of a reply that definitely did not go out. */
export const RETRY_BACKOFF_MS = [5_000, 30_000, 120_000];

export type { DeliveryInput };

type Reply = (connectionId: string, to: string, text: string, operationKey: string) => Promise<void>;

type Outcome = { kind: "failed" | "unknown"; retryable: boolean; code: string; message: string };

/** Sorts a send failure into "never left" (safe to retry when transient) and "may have arrived" (never resent on its own). */
export function classifySendFailure(error: unknown): Outcome {
  if (error instanceof ChannelError) {
    const info = CHANNEL_ERROR_INFO[error.code];
    const unknown = error.code === "CHANNEL_SEND_OUTCOME_UNKNOWN";
    return { kind: unknown ? "unknown" : "failed", retryable: !unknown && error.retryable, code: error.code, message: `${info.reason}${info.hint ? `. ${info.hint}` : ""}` };
  }
  const code = String((error as { code?: unknown } | null)?.code ?? "SEND_FAILED");
  const message = (error instanceof Error ? error.message : String(error)).slice(0, 300);
  return { kind: "failed", retryable: false, code, message };
}

/**
 * Gets an agent's reply to the person on the channel they wrote from. The turn only counts as succeeded once the
 * reply is delivered: a definite failure is retried with backoff when it may be transient; an unknown outcome is never
 * resent automatically (it could arrive twice); anything left over is a failed turn a person can resend or mark delivered.
 */
export class ReplyDelivery {
  private readonly timers = new Set<NodeJS.Timeout>();
  private sweeping: NodeJS.Timeout | undefined;

  constructor(
    private readonly options: {
      service: Pick<AgentService, "deliveries" | "settleInterruptedDeliveries" | "setReplyDelivered" | "clockMs" | "get" | "getSession" | "completeTurn">;
      /** The project root of a session's agent: one root, or a lookup for an owner whose agents are in several. */
      projectRoot: string | ((sessionId: string) => Promise<string | undefined>);
      reply: Reply;
      consumerAuthorization?: ConsumerAuthorization | undefined;
      log?: (message: string) => void;
      backoffMs?: number[];
    },
  ) {}

  private get backoff(): number[] {
    return this.options.backoffMs ?? RETRY_BACKOFF_MS;
  }

  /** Record the reply and make the first attempt. Resolves with the delivery's state after that attempt. */
  async deliver(input: DeliveryInput): Promise<AgentDelivery> {
    const { deliveries } = this.options.service;
    const existing = await deliveries.get(input.turnId);
    if (existing) return existing;
    await deliveries.create(input);
    return (await this.attempt(input.turnId, "first")).row;
  }

  private async rootOf(sessionId: string): Promise<string> {
    const root = this.options.projectRoot;
    if (typeof root === "string") return root;
    const found = await root(sessionId);
    if (found === undefined) throw new AgentError("agent.session_not_found");
    return found;
  }

  private async assertAuthorized(turnId: string, sessionId: string): Promise<void> {
    const auth = this.options.consumerAuthorization;
    const projectRoot = await this.rootOf(sessionId);
    const { session } = await this.options.service.getSession(projectRoot, sessionId);
    const definition = (await this.options.service.get(projectRoot, session.agentId)).definition;
    if (!isAuthenticatedChannelSource(session.source, definition)) return;
    if (!auth) throw new ConsumerAccessError("identity.not_available");
    const binding = await auth.bindingFor(session.id);
    if (!binding) throw new ConsumerAccessError("identity.not_available");
    await auth.validateConversation(session.id, binding.sessionId, binding.agentId, session.revision);
  }

  private async denyDelivery(turnId: string, sessionId: string, current: AgentDelivery): Promise<AgentDelivery> {
    const saved = (await this.options.service.deliveries.patch(turnId, {
      state: "failed",
      errorCode: "identity.not_available",
      errorMessage: "Authorization was revoked before delivery",
      retryable: false,
      nextAttemptAt: null,
    }))!;
    await this.options.service.setReplyDelivered(turnId, false);
    await this.options.service.completeTurn(await this.rootOf(sessionId), turnId, {
      status: "failed",
      errorCode: "identity.not_available",
      assistantText: current.text,
    }).catch(() => undefined);
    this.options.log?.(`agent reply ${turnId} dropped (identity.not_available)`);
    return saved;
  }

  private async attempt(turnId: string, kind: DeliveryClaim): Promise<{ row: AgentDelivery; won: boolean }> {
    const { service } = this.options;
    const automatic = kind !== "manual";
    const current = await service.deliveries.claim(turnId, kind);
    if (!current) return { row: (await service.deliveries.get(turnId))!, won: false };
    try {
      await this.assertAuthorized(turnId, current.sessionId);
    } catch (error) {
      if (error instanceof ConsumerAccessError) return { row: await this.denyDelivery(turnId, current.sessionId, current), won: true };
      throw error;
    }
    const attempts = current.attempts;
    try {
      await this.options.reply(current.connectionId, current.replyTo, current.text, `agent-reply:${current.sessionId}:${turnId}:${attempts}`);
    } catch (error) {
      const outcome = classifySendFailure(error);
      const retry = automatic && outcome.kind === "failed" && outcome.retryable && attempts <= this.backoff.length;
      const delay = this.backoff[attempts - 1];
      const next = retry && delay !== undefined ? new Date(service.clockMs() + delay).toISOString() : null;
      const saved = (await service.deliveries.patch(turnId, { state: outcome.kind, errorCode: outcome.code, errorMessage: outcome.message, retryable: next !== null, nextAttemptAt: next }))!;
      if (next === null) await service.setReplyDelivered(turnId, false);
      else if (delay !== undefined) this.later(delay);
      this.options.log?.(`agent reply ${turnId} ${outcome.kind} (${outcome.code}) after attempt ${attempts}${next ? `, retrying at ${next}` : ""}`);
      return { row: saved, won: true };
    }
    const saved = (await service.deliveries.patch(turnId, { state: "delivered", errorCode: null, errorMessage: null, retryable: false, nextAttemptAt: null }))!;
    await service.setReplyDelivered(turnId, true);
    return { row: saved, won: true };
  }

  private later(delayMs: number): void {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      this.sweepInBackground();
    }, delayMs + 50);
    timer.unref?.();
    this.timers.add(timer);
  }

  private sweepInBackground(): void {
    this.sweep().catch((error: unknown) => {
      this.options.log?.(`agent reply sweep failed: ${error instanceof Error ? error.message : String(error)}`);
    });
  }

  async sweep(): Promise<number> {
    const due = await this.options.service.deliveries.due();
    let attempted = 0;
    for (const delivery of due) {
      const before = await this.options.service.deliveries.get(delivery.turnId);
      if (!before || before.state !== "failed") continue;
      const after = await this.attempt(delivery.turnId, "retry");
      if (after.won && after.row.attempts > before.attempts) attempted += 1;
    }
    return attempted;
  }

  async start(intervalMs = 15_000): Promise<void> {
    const settled = await this.options.service.settleInterruptedDeliveries();
    if (settled.length > 0) this.options.log?.(`agent replies: ${settled.length} send(s) were cut off by a restart and need a person to resend or mark delivered`);
    this.sweepInBackground();
    this.sweeping = setInterval(() => this.sweepInBackground(), intervalMs);
    this.sweeping.unref?.();
  }

  stop(): void {
    if (this.sweeping) clearInterval(this.sweeping);
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
  }

  async resend(turnId: string): Promise<AgentDelivery> {
    const current = await this.options.service.deliveries.get(turnId);
    if (!current) throw new AgentError("agent.not_found", "This turn has no reply to send");
    if (current.state !== "failed" && current.state !== "unknown") throw new AgentError("agent.invalid", `The reply is ${current.state}; only a failed or unconfirmed reply can be resent`);
    return (await this.attempt(turnId, "manual")).row;
  }

  async markDelivered(turnId: string): Promise<AgentDelivery> {
    const current = await this.options.service.deliveries.get(turnId);
    if (!current) throw new AgentError("agent.not_found", "This turn has no reply to send");
    if (current.state === "delivered") return current;
    const saved = (await this.options.service.deliveries.patch(turnId, { state: "delivered", errorCode: null, errorMessage: null, retryable: false, nextAttemptAt: null }))!;
    await this.options.service.setReplyDelivered(turnId, true);
    return saved;
  }
}