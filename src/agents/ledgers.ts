import type { OwnerScope } from "../owner/ownerScope.js";
import type { AgentStorePort, DeliveryPatch } from "./storePort.js";
import { agentProjectKey, type AgentDelivery } from "./store.js";

export type DeliveryInput = { turnId: string; sessionId: string; connectionId: string; provider: string; replyTo: string; text: string };
export type DeliveryClaim = "first" | "retry" | "manual";

/** What reply delivery needs of storage, and nothing else. */
export type DeliveryLedger = {
  create(input: DeliveryInput): Promise<AgentDelivery>;
  get(turnId: string): Promise<AgentDelivery | undefined>;
  patch(turnId: string, patch: DeliveryPatch): Promise<AgentDelivery | undefined>;
  due(): Promise<AgentDelivery[]>;
  /**
   * Take the right to send, atomically: moves the delivery to `sending` only if it is still in a state this kind of
   * attempt may start from. Returns the claimed row, or undefined when someone else holds it or it already went out.
   */
  claim(turnId: string, kind: DeliveryClaim): Promise<AgentDelivery | undefined>;
};

export function deliveryLedger(store: AgentStorePort, nowIso: () => string, owner: () => OwnerScope): DeliveryLedger {
  return {
    async create(input) {
      const now = nowIso();
      const delivery: AgentDelivery = { ...input, state: "pending", attempts: 0, errorCode: null, errorMessage: null, retryable: false, nextAttemptAt: null, createdAt: now, updatedAt: now };
      await store.insertDelivery(owner(), delivery);
      return delivery;
    },
    get: (turnId) => store.getDelivery(owner(), turnId),
    async patch(turnId, patch) {
      await store.updateDelivery(owner(), turnId, patch, nowIso());
      return store.getDelivery(owner(), turnId);
    },
    due: () => store.dueDeliveries(owner(), nowIso()),
    claim(turnId, kind) {
      const now = nowIso();
      const scope = owner();
      return kind === "first"
        ? store.claimDelivery(scope, turnId, ["pending"], now)
        : kind === "manual"
          ? store.claimDelivery(scope, turnId, ["failed", "unknown"], now)
          : store.claimDelivery(scope, turnId, ["failed"], now, { dueRetry: true });
    },
  };
}

/** What the scheduler needs of storage: when each scheduled agent runs next. */
export type ScheduleLedger = {
  nextRun(projectRoot: string, agentId: string): Promise<string | undefined>;
  setNextRun(projectRoot: string, agentId: string, nextRunAt: string): Promise<void>;
};

export function scheduleLedger(store: AgentStorePort, owner: () => OwnerScope): ScheduleLedger {
  return {
    nextRun: (projectRoot, agentId) => store.getScheduleNextRun(owner(), agentProjectKey(projectRoot), agentId),
    setNextRun: (projectRoot, agentId, nextRunAt) => store.setScheduleNextRun(owner(), agentProjectKey(projectRoot), agentId, nextRunAt),
  };
}
