import type { OwnerScope } from "../owner/ownerScope.js";

export type TimerKind =
  | "trigger.schedule"
  | "trigger.github_poll"
  | "trigger.reconcile"
  | "agent.schedule";

export const TIMER_KINDS: readonly TimerKind[] = [
  "trigger.schedule",
  "trigger.github_poll",
  "trigger.reconcile",
  "agent.schedule",
];

export type TimerRecord = {
  owner: OwnerScope;
  /** Stable, derived from what the timer is for, e.g. `trigger.schedule:<triggerStoreId>`. */
  timerId: string;
  kind: TimerKind;
  /** ISO UTC. */
  dueAt: string;
  /** Small JSON; never a secret. */
  payload: unknown;
};

export type ClaimedTimer = TimerRecord & { claimToken: string };

/**
 * Durable "at time T, do X for owner O" rows, claimed by whoever runs timers.
 * Owner-aware from the start. Both implementations pass
 * `src/conformance/timerStoreConformance.ts`.
 */
export interface TimerStore {
  /** Upsert by (owner, timerId). Replaces dueAt and payload, and drops any live claim. */
  set(timer: TimerRecord): Promise<void>;
  cancel(owner: OwnerScope, timerId: string): Promise<void>;
  /** Atomically claim up to `limit` timers with dueAt <= now and no live claim. A claim expires after leaseMs. */
  claimDue(input: { now: string; limit: number; leaseMs: number }): Promise<ClaimedTimer[]>;
  /** Delete the timer if it still has this claim and wasn't set again since; otherwise leave the newer row. */
  complete(owner: OwnerScope, timerId: string, claimToken: string): Promise<void>;
  /** Earliest `dueAt` over every timer, or undefined when there are none. */
  nextDueAt(): Promise<string | undefined>;
}
